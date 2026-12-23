#!/usr/bin/env node
// custom GitHub MCP - full tool matrix, acting as an MCP client through this deployment's Worker (no other GitHub
// connection involved, so every result is about THIS server). Works ONLY in the throwaway repository given in
// E2E_REPO (default: mcp-tool-sandbox, same owner as this repository); never touches another repository except a
// temporary "<E2E_REPO>-tmp-<id>" it creates and deletes itself (delete_repository test) and the temporary
// "<E2E_REPO>-tpl-<id>" / "<E2E_REPO>-tplcopy-<id>" pair (create_repository_from_template test). Exception, read-only: the
// wait_for_checks test reads the checks of this workflow's own commit (GITHUB_REPOSITORY @ GITHUB_SHA).
// Result per tool: PASS, FAIL, LIMITED (the call reached GitHub but the account/plan/token or GitHub's search index
// can't do it here, e.g. 403 Administration, not indexed yet) or SKIP. Prints JSON + Markdown; no secrets, no file
// contents. Needs: WORKER_URL, MCP_KEY, GITHUB_REPOSITORY_OWNER (or E2E_OWNER).
import fs from "node:fs";
import crypto from "node:crypto";
import { makeSpacer } from "./e2e-spacing.mjs";
import { selfOverviewArgs } from "./e2e-overview.mjs";

const W = String(process.env.WORKER_URL || "").replace(/\/+$/, "");
const KEY = String(process.env.MCP_KEY || "").split(/[\s,]+/).filter(Boolean)[0];
const O = process.env.E2E_OWNER || process.env.GITHUB_REPOSITORY_OWNER;
const R = process.env.E2E_REPO || "mcp-tool-sandbox";
// Throwaway repositories only: the tests merge into main, rewrite the description and delete labels.
if (!/sandbox/i.test(R) || R === String(process.env.GITHUB_REPOSITORY || "").split("/")[1]) {
  console.error("E2E_REPO must be a throwaway repository whose name contains \"sandbox\""); process.exit(2);
}
const RUN = String(process.env.GITHUB_RUN_ID || Date.now()).slice(-8);
const B = `e2e/${RUN}`;
if (!W || !KEY || !O) { console.error("WORKER_URL, MCP_KEY and GITHUB_REPOSITORY_OWNER (or E2E_OWNER) are required"); process.exit(2); }

const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");
const gitBlobSha = (b) => crypto.createHash("sha1").update(Buffer.concat([Buffer.from(`blob ${b.length}\0`), b])).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let id = 0;

async function rpc(method, params) {
  const res = await fetch(`${W}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", authorization: ["Bearer", KEY].join(" "), "x-mcp-test": "1" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    signal: AbortSignal.timeout(170000),
  });
  const text = await res.text();
  const data = text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).pop() || text;
  try { return JSON.parse(data); } catch { return { error: { message: `http ${res.status}: ${text.slice(0, 200)}` } }; }
}

class ToolError extends Error {}
// call(name, args) -> parsed JSON (or raw text); throws ToolError with the tool's message on isError.
// TODO 164(3): repository-creating calls share GitHub's per-account content-creation limit (run 48036512485 hit a
// secondary limit); keep at least E2E_REPO_CREATE_GAP_S seconds (default 15, 0 = off) between them.
const REPO_CREATE_TOOLS = new Set(["create_repository", "create_repository_from_template", "fork_repository"]);
const repoCreateGap = makeSpacer({ gapMs: 1000 * Number(process.env.E2E_REPO_CREATE_GAP_S ?? 15), sleep });
async function call(name, args = {}) {
  if (REPO_CREATE_TOOLS.has(name)) await repoCreateGap();
  const r = await rpc("tools/call", { name, arguments: args });
  if (r.error) throw new ToolError(r.error.message);
  // Text items plus embedded resources (get_file_contents returns the file as a "resource" item).
  const text = (r.result?.content || []).map((c) => c.text || c.resource?.text || (c.resource?.blob ? Buffer.from(c.resource.blob, "base64").toString("utf8") : "")).join("\n");
  if (r.result?.isError) throw new ToolError(text.slice(0, 400));
  callLog.push({ tool: name, bytes: Buffer.byteLength(text) });
  try { return JSON.parse(text); } catch { return text; }
}
const callLog = [];

const results = {};
const LIMIT_RE = /\/artifacts[^ ]*: 404|403|Resource not accessible|Must have admin|admin rights|not found: twirp|not indexed|disabled|not enabled|Advanced Security|404 Not Found.*(alerts|discussions|projects)|requires.*(Copilot|license)|validation failed.*search|422.*(not.*allowed|Reference already exists)|\/orgs\/[^ ]+ 404|may not have access|security_events|Resource not accessible|Copilot|not found as user or organization|Personal Access Tokens are not support|properties\/values: 404|security-advisories: 404|projectsV2\/\d+: 404|Upgrade to GitHub Pro|Could not resolve to an Organization|code-quality\/findings\/\d+: 404|automation service request failed|fixture missing|session events service rejected|projectsV2\/\d+\/items\/\d+: 404|scanning is (not enabled|disabled)|Dependabot alerts are disabled/i;
const RATE_RE = /secondary rate limit|submitted too quickly|API rate limit exceeded|abuse detection|RATE_LIMITED:/i;
async function t(tool, fn, { soft = false, label = tool } = {}) {
  const t0 = Date.now();
  try {
    const note = await fn();
    results[label] = { tool, status: "PASS", ms: Date.now() - t0, note: note ? String(note).slice(0, 160) : undefined };
  } catch (e) {
    const full = String(e && e.message || e).replace(/\s+/g, " ");
    // Classify on the FULL message: request ids vary in length, so a fixed cut can drop the deciding words.
    // GitHub throttling is not a tool defect: report it as RATE (counted and shown, but the job stays green).
    // Run 48036512485: the PAT hit a secondary limit mid-run and later calls failed over to the App.
    const rate = RATE_RE.test(full);
    results[label] = { tool, status: rate ? "RATE" : soft && LIMIT_RE.test(full) ? "LIMITED" : "FAIL", ms: Date.now() - t0, note: full.slice(0, 240) };
  }
}
const ok = (cond, msg) => { if (!cond) throw new Error(msg); };
const arr = (x) => Array.isArray(x) ? x : (x?.items || x?.issues || x?.pull_requests || x?.labels || x?.workflow_runs || x?.workflows || x?.files || x?.tree || []);

async function main() {
  const t0 = Date.now();
  const meta = { started_utc: new Date().toISOString(), owner: O, repo: R, branch: B };
  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e-tools", version: "1" } });
  meta.server = init.result?.serverInfo;

  // Wake the runner (retry like an agent).
  for (let i = 0; i < 24; i++) {
    try { const me = await call("get_me"); meta.login = me.login; break; } catch (e) {
      if (!/starting/i.test(e.message)) throw e;
      await sleep(15000);
    }
  }
  meta.seconds_until_runner = Math.round((Date.now() - t0) / 1000);
  const list = await rpc("tools/list", {});
  // Prefix listing (#102) lists only a few tools: complete the catalogue (with schemas) through github_tools.
  { const shown = list.result?.tools || []; let all = []; try { all = JSON.parse((await rpc("tools/call", { name: "github_tools", arguments: { limit: 200 } })).result.content[0].text).tools || []; } catch {} const miss = all.map((t) => t.name).filter((n) => !shown.some((s) => s.name === n)); for (let i = 0; i < miss.length; i += 20) { try { shown.push(...(JSON.parse((await rpc("tools/call", { name: "github_tools", arguments: { names: miss.slice(i, i + 20) } })).result.content[0].text).tools || [])); } catch {} } if (list.result) list.result.tools = shown; }
  const all = (list.result?.tools || []).map((x) => x.name).sort();
  meta.tools_listed = all.length;
  const has = (n) => all.includes(n);

  // Keep the real Worker path visible even with maximum tunnel sampling.
  // Disabled App access is a valid refusal, never retry without dry_run.
  if (process.env.E2E_LEDGER && process.env.E2E_LANE!=='worker') {
    await t('Worker authentication refusal',async()=>{
      const response=await fetch(`${W}/mcp`,{method:'POST',headers:{'content-type':'application/json','x-mcp-test':'1'},
        body:JSON.stringify({jsonrpc:'2.0',id:++id,method:'ping'}),redirect:'error',signal:AbortSignal.timeout(20000)});
      await response.body?.cancel();
      ok(response.status===401,'missing credentials must be refused');
    });
    await t('github',async()=>{await call('github',{tool:'get_me',arguments:{}})},{label:'Worker prefix get_me'});
    await t('full_app',async()=>{
      const reply=await rpc('tools/call',{name:'full_app',arguments:{
        command:'get-a-repository',params:{owner:O,repo:R},dry_run:true}});
      const reason=reply.error?.message||reply.result?.content?.[0]?.text||'';
      if(reply.error || reply.result?.isError){
        ok(/PERMISSION_DENIED|disabled|not enabled|not configured|switched off|not allowed/i.test(reason),'unexpected App refusal');
        return 'Worker refused App access';
      }
      ok(reply.result?.content?.length,'missing dry-run result');
    });
  }

  // ---------------- context / users ----------------
  await t("get_me", async () => (await call("get_me")).login);
  await t("get_teams", async () => { await call("get_teams"); }, { soft: true });
  await t("search_users", async () => { const r = await call("search_users", { query: O }); ok(JSON.stringify(r).includes(O), "own login not found"); });
  await t("github_support_docs_search", async () => { const r = await call("github_support_docs_search", { query: "How do I delete a branch?" }); ok(String(r).length > 50, "empty"); }, { soft: true }); // needs Copilot on the account ("Failed to get user CopilotInfo" on PAT and App)
  await t("list_copilot_spaces", async () => { await call("list_copilot_spaces"); }, { soft: true });

  // ---------------- repos / files ----------------
  const main0 = arr(await call("list_branches", { owner: O, repo: R })).find((b) => b.name === "main");
  ok(main0, `${O}/${R} has no main branch (create the sandbox repo first)`);
  await t("create_branch", async () => { await call("create_branch", { owner: O, repo: R, branch: B, from_branch: "main" }); });
  await t("list_branches", async () => { ok(arr(await call("list_branches", { owner: O, repo: R, perPage: 100 })).some((b) => b.name === B), "new branch missing"); });
  let f1sha;
  await t("create_or_update_file", async () => {
    const r = await call("create_or_update_file", { owner: O, repo: R, branch: B, path: `x/${RUN}/a.txt`, content: "alpha v1\n", message: "e2e: create" });
    f1sha = r.content?.sha;
    const u = await call("create_or_update_file", { owner: O, repo: R, branch: B, path: `x/${RUN}/a.txt`, content: "alpha v2\n", message: "e2e: update", sha: f1sha });
    ok(u.content?.sha && u.content.sha !== f1sha, "update gave no new sha");
    return "create + update";
  });
  await t("get_file_contents", async () => {
    const r = await call("get_file_contents", { owner: O, repo: R, path: `x/${RUN}/a.txt`, ref: `refs/heads/${B}` });
    ok(JSON.stringify(r).includes("alpha v2") || String(r).includes("alpha v2"), "content mismatch");
  });
  // 2026-12-11: get_file_blame on the file just written (a missing path answers an EMPTY blame, not 404 - official behaviour)
  await t("get_file_blame", async () => {
    const r = await call("get_file_blame", { owner: O, repo: R, path: `x/${RUN}/a.txt`, ref: B });
    ok(Array.isArray(r.ranges) && r.ranges.length >= 1 && r.commits && Object.keys(r.commits).length >= 1, `no blame: ${JSON.stringify(r).slice(0, 160)}`);
    return `${r.ranges.length} range(s)`;
  });
  await t("push_files", async () => { await call("push_files", { owner: O, repo: R, branch: B, message: "e2e: push 2", files: [{ path: `x/${RUN}/p1.md`, content: "# p1\n" }, { path: `x/${RUN}/p2.md`, content: "# p2\n" }] }); });
  await t("delete_file", async () => { await call("delete_file", { owner: O, repo: R, branch: B, path: `x/${RUN}/p2.md`, message: "e2e: delete" }); });
  let headSha;
  await t("list_commits", async () => { const c = arr(await call("list_commits", { owner: O, repo: R, sha: B, perPage: 5 })); headSha = c[0]?.sha; ok(c.length >= 3, `only ${c.length} commits`); });
  await t("get_commit", async () => { const c = await call("get_commit", { owner: O, repo: R, sha: headSha || B }); ok(c.sha || c.commit, "no commit"); });
  await t("get_repository_tree", async () => { const r = await call("get_repository_tree", { owner: O, repo: R, tree_sha: B, recursive: true, path_filter: `x/${RUN}/` }); ok(JSON.stringify(r).includes(`x/${RUN}/a.txt`), "file not in tree"); }); // path_filter: the official tool lists ~500 entries at most
  await t("search_repositories", async () => { const r = await call("search_repositories", { query: `repo:${O}/${R}` }); ok(JSON.stringify(r).includes(R), "repo not found"); }, { soft: true });
  await t("search_code", async () => { await call("search_code", { query: `alpha repo:${O}/${R}` }); return "called (private repos are often not indexed)"; }, { soft: true });
  await t("search_commits", async () => { await call("search_commits", { query: `repo:${O}/${R} e2e` }); }, { soft: true });
  await t("list_tags", async () => { await call("list_tags", { owner: O, repo: R }); });
  await t("list_releases", async () => { await call("list_releases", { owner: O, repo: R }); });
  await t("get_latest_release", async () => { try { await call("get_latest_release", { owner: O, repo: R }); } catch (e) { ok(/404|not found|no release/i.test(e.message), e.message); return "no releases (404, expected)"; } });

  // ---------------- custom: exact bytes ----------------
  const bin = Buffer.concat([crypto.randomBytes(2000), Buffer.from([0, 13, 10, 0, 255])]);
  await t("write_binary", async () => { const r = await call("write_binary", { owner: O, repo: R, branch: B, path: `x/${RUN}/b.bin`, message: "e2e: binary", content_base64: bin.toString("base64"), expected_sha256: sha256(bin) }); ok(r.sha256_match, "sha mismatch"); });
  await t("read_file_any_size", async () => { const r = await call("read_file_any_size", { owner: O, repo: R, path: `x/${RUN}/b.bin`, ref: B, as: "base64" }); ok(sha256(Buffer.from(r.content_base64, "base64")) === sha256(bin), "bytes differ"); });
  await t("upload_chunk+commit_files", async () => {
    const a = Buffer.from("part one\n"), b2 = Buffer.from("part two\n");
    const u0 = await call("upload_chunk", { seq: 0, data_base64: a.toString("base64") });
    await call("upload_chunk", { seq: 1, upload_id: u0.upload_id, data_base64: b2.toString("base64") });
    const r = await call("commit_files", { owner: O, repo: R, branch: B, message: "e2e: commit_files", files: [{ path: `x/${RUN}/chunked.txt`, upload_id: u0.upload_id }, { path: `x/${RUN}/log.md`, text: "line 1" }, { path: `x/${RUN}/never.txt`, delete: true }] });
    ok(r.files[`x/${RUN}/chunked.txt`].sha256 === sha256(Buffer.concat([a, b2])), "chunked bytes differ");
    ok((r.not_found || []).includes(`x/${RUN}/never.txt`), "missing delete not reported");
  }, { label: "upload_chunk + commit_files" });
  await t("delete_upload", async () => {
    const u = await call("upload_chunk", { seq: 0, data_base64: Buffer.from("abandoned\n").toString("base64") });
    const d = await call("delete_upload", { upload_ids: [u.upload_id] });
    ok(d.deleted.length === 1 && d.deleted[0].upload_id === u.upload_id && d.freed_bytes === 10, "upload not deleted");
    const again = await call("delete_upload", { upload_id: u.upload_id });
    ok(again.deleted.length === 0 && again.not_found.includes(u.upload_id), "repeat not reported as not_found");
  });
  await t("append_text", async () => {
    const r = await call("append_text", { owner: O, repo: R, branch: B, path: `x/${RUN}/log.md`, message: "e2e: append", text: "line 2" });
    ok(r.bytes_after === 13, `bytes_after ${r.bytes_after}`);
    ok(r.git_blob_sha === gitBlobSha(Buffer.from("line 1\nline 2")), `git_blob_sha ${r.git_blob_sha}`);
    return "bytes + blob sha ok";
  });
  await t("server_info", async () => { const r = await call("server_info"); ok(r.server === "custom-github-mcp", JSON.stringify(r).slice(0, 120)); return `runner ${r.runner_version}`; });
  // Use the ordinary hybrid client: server_info stays Worker-pinned so the
  // trusted connection tier is applied. Never copy diagnostics to the report.
  for(const [view,key] of Object.entries({summary:'health',rate:'rate',apps:'apps',tokens:'tokens',
    health:'uploads',logs:'audit_log',usage:'gh_cli',tools:'own_tools',full:'server'})){
    await t('server_info',async()=>{
      const r=await call('server_info',{view:[view]});
      ok(r && typeof r==='object' && Object.hasOwn(r,key) && (view==='full'||!('server' in r)),`unexpected ${view} projection`);
    },{label:`server_info: ${view}`});
  }
  // Optional "repo:path" of a real file to read; empty by default (the result is public, so no private names here).
  const probe = String(process.env.E2E_PADDED_PROBE || "");
  if (probe.includes(":")) {
    const [pr, pp] = [probe.slice(0, probe.indexOf(":")), probe.slice(probe.indexOf(":") + 1)];
    await t("read_file_padded (coach's real file, read-only)", async () => {
      const r = await call("read_file_padded", { owner: O, repo: pr, path: pp });
      const buf = Buffer.from(r.content_base64, "base64");
      ok(buf.length === r.size && sha256(buf) === r.sha256 && gitBlobSha(buf) === r.git_blob_sha, "bytes do not verify");
      return `probe file: ${r.size} B verified; result ${callLog.at(-1).bytes} B`;
    }, { soft: true, label: "read_file_padded (coach's real file, read-only)" });
  }
  await t("list_files", async () => { const r = await call("list_files", { owner: O, repo: R, ref: B, path: `x/${RUN}` }); ok(r.count >= 4, `count ${r.count}`); });
  // G8 (2026-12-14): the server's own code folders are guarded like workflow files; a test call never gets workflow
  // permission, so a DRY RUN on runner/ of this very repository must be refused (nothing is ever written).
  await t("guard: server code (G8)", async () => { const SR = String(process.env.GITHUB_REPOSITORY || "").split("/")[1] || "github-mcp"; try { await call("commit_files", { owner: O, repo: SR, branch: "main", message: "x", dry_run: true, files: [{ path: "runner/e2e-g8-probe.mjs", text: "x" }] }); } catch (e) { ok(/guarded like workflow files/i.test(e.message), e.message); return "refused"; } throw new Error("NOT refused"); }, { label: "guard: server code (G8)" });
  await t("guard: workflow path", async () => { try { await call("commit_files", { owner: O, repo: R, branch: B, message: "x", files: [{ path: ".github/workflows/x.yml", text: "on: push" }] }); } catch (e) { ok(/refused/i.test(e.message), e.message); return "refused"; } throw new Error("NOT refused"); }, { label: "guard: workflow path" });
  await t("guard: owner", async () => { try { await call("read_file_any_size", { owner: "octocat", repo: "Hello-World", path: "README", as: "none" }); } catch (e) { ok(/not allowed/i.test(e.message), e.message); return "refused"; } throw new Error("NOT refused"); }, { label: "guard: owner" });

  // ---------------- custom: 0.4.0 / 0.5.0 ----------------
  const logBuf = Buffer.from("line 1\nline 2");
  await t("read_blob", async () => { const r = await call("read_blob", { owner: O, repo: R, blob_sha: gitBlobSha(bin), as: "none" }); ok(r.matches_sha && r.size === bin.length, "blob mismatch"); });
  await t("patch_text", async () => { const r = await call("patch_text", { owner: O, repo: R, branch: B, path: `x/${RUN}/log.md`, message: "e2e: patch", edits: [{ old: "line 2", new: "line two" }] }); ok(r.written, "not written"); });
  await t("grep_repo", async () => { const r = await call("grep_repo", { owner: O, repo: R, ref: B, pattern: "line two", path_prefix: `x/${RUN}/` }); ok(JSON.stringify(r).includes("log.md"), "no match"); });
  await t("copy_path", async () => { const r = await call("copy_path", { owner: O, repo: R, branch: B, message: "e2e: copy", items: [{ from: `x/${RUN}/b.bin`, to: `x/${RUN}/copy/b.bin` }] }); ok(r.written && r.files[0].blob_sha === gitBlobSha(bin), "copy wrong"); });
  await t("download_folder", async () => {
    // TODO-6 #101: the whole x/RUN folder as zip slices (same commit, same SHA-256), files paging, save_to
    const first = await call("download_folder", { owner: O, repo: R, path: `x/${RUN}`, ref: B, max_inline_bytes: 3000 });
    ok(first.file_count >= 4 && first.zip && /^[0-9a-f]{40}$/.test(first.commit), "no zip");
    const parts = [Buffer.from(first.content_base64, "base64")];
    let off = first.next_offset, slices = 1;
    while (off !== null && slices < 200) {
      const r = await call("download_folder", { owner: O, repo: R, path: `x/${RUN}`, ref: first.commit, offset: off, max_inline_bytes: 3000, expected_sha256: first.zip.sha256, manifest_limit: 0 });
      parts.push(Buffer.from(r.content_base64, "base64")); off = r.next_offset; slices++;
    }
    const zip = Buffer.concat(parts);
    ok(slices >= 2, `only ${slices} slice(s)`);
    ok(zip.length === first.zip.bytes && sha256(zip) === first.zip.sha256, "zip bytes differ");
    const cb = first.manifest.find((m) => m.path === "copy/b.bin");
    ok(cb && cb.git_blob_sha === gitBlobSha(bin), "copy/b.bin blob sha differs");
    const seen = [];
    let fo = 0;
    while (fo !== null) { const p = await call("download_folder", { owner: O, repo: R, path: `x/${RUN}`, ref: first.commit, format: "files", file_offset: fo, file_limit: 2 }); seen.push(...p.files.map((f) => f.path)); fo = p.next_file_offset; }
    ok(seen.length === first.file_count && new Set(seen).size === seen.length, "files paging wrong");
    const s = await call("download_folder", { owner: O, repo: R, path: `x/${RUN}`, ref: first.commit, save_to: { owner: O, repo: R, branch: B, path: `x/${RUN}-dl/folder.zip` } });
    ok(s.saved && s.saved.git_blob_sha === gitBlobSha(zip), "saved zip differs");
  });
  await t("wait_for_checks", async () => {
    // research #83 item 24: commit statuses on the throwaway branch drive pending -> failure -> success.
    const ctx = `e2e/wfc-${RUN}`;
    const r0 = await call("wait_for_checks", { owner: O, repo: R, ref: B, timeout_s: 0 });
    const S = r0.sha;
    ok(/^[0-9a-f]{40}$/.test(S || ""), "ref not resolved");
    const status = (state) => call("github_api", { method: "POST", path: `/repos/${O}/${R}/statuses/${S}`, body: { state, context: ctx, description: "e2e wait_for_checks" } });
    await status("pending");
    // A status just written can be missing for a moment (seen 2026-12-04 run 47317580948: no_checks right after "pending").
    let r1;
    for (let i = 0; i < 4; i++) { r1 = await call("wait_for_checks", { owner: O, repo: R, ref: S, timeout_s: 0, names: [ctx] }); if (r1.counts && r1.counts.total === 1) break; await sleep(2000); }
    ok(r1.state === "pending" && r1.counts.total === 1 && r1.next && r1.next.ref === S, `pending: ${JSON.stringify(r1).slice(0, 160)}`);
    await status("failure");
    const r2 = await call("wait_for_checks", { owner: O, repo: R, ref: S, timeout_s: 10, names: [ctx] });
    ok(r2.state === "failure" && r2.finished && !r2.next, `failure: ${JSON.stringify(r2).slice(0, 160)}`);
    await status("success");
    // GitHub's combined status can lag a write by a moment (seen 2026-12-04: "failure" read right after "success" was set).
    let r3;
    for (let i = 0; i < 4; i++) { r3 = await call("wait_for_checks", { owner: O, repo: R, ref: S, timeout_s: 10, names: [ctx] }); if (r3.state === "success") break; await sleep(2000); }
    ok(r3.state === "success" && r3.counts.success === 1, `success: ${JSON.stringify(r3).slice(0, 160)}`);
    return `statuses pending -> failure -> success${r0.warnings ? " (token can't read check runs here: " + r0.warnings.length + " warning)" : ""}`;
  }, { soft: true }); // LIMITED when the token lacks "Commit statuses: write" on the sandbox
  await t("upload_release_asset", async () => {
    // research #83 item 20: a DRAFT release on the sandbox (no tag is created until publish), one asset uploaded,
    // a same-name upload refused, then replaced from an upload_chunk upload; the release is deleted at the end.
    const tag = `e2e-asset-${RUN}`;
    const rel = await call("github_api", { method: "POST", path: `/repos/${O}/${R}/releases`, body: { tag_name: tag, name: tag, draft: true, target_commitish: B }, verbosity: "minimal", fields: ["id", "tag_name", "draft"] });
    const id = rel.data && rel.data.id;
    ok(id && rel.data.draft === true, `draft release not created: ${JSON.stringify(rel).slice(0, 160)}`);
    try {
      const a1 = crypto.randomBytes(3000);
      const u1 = await call("upload_release_asset", { owner: O, repo: R, tag, name: "e2e.bin", content_base64: a1.toString("base64"), expected_sha256: sha256(a1) });
      ok(u1.uploaded && u1.asset.size === 3000 && u1.sha256 === sha256(a1) && u1.release.id === id && u1.release.draft, `upload 1: ${JSON.stringify(u1).slice(0, 200)}`);
      // Since the 2026-12-10 bug hunt a refusal (refused: true) answers isError: true with the same JSON body.
      let dup = null, dupIsError = false;
      try { dup = await call("upload_release_asset", { owner: O, repo: R, release_id: id, name: "e2e.bin", content_base64: "eA==" }); }
      catch (e) { dupIsError = true; const m = String(e.message || ""); try { dup = JSON.parse(m.slice(m.indexOf("{"))); } catch { dup = { raw: m.slice(0, 200) }; } }
      ok(dupIsError && dup.uploaded === false && dup.refused === true && dup.existing_asset_id === u1.asset.id, `same name not refused as an error: ${JSON.stringify(dup).slice(0, 160)}`);
      const a2 = crypto.randomBytes(5000);
      const up = await call("upload_chunk", { seq: 0, data_base64: a2.toString("base64") });
      const u2 = await call("upload_release_asset", { owner: O, repo: R, release_id: id, name: "e2e.bin", upload_id: up.upload_id, overwrite: true });
      ok(u2.uploaded && u2.asset.size === 5000 && u2.replaced && u2.replaced.id === u1.asset.id, `overwrite: ${JSON.stringify(u2).slice(0, 200)}`);
      const list = await call("github_api", { path: `/repos/${O}/${R}/releases/${id}/assets`, fields: ["id", "name", "size"] });
      ok(Array.isArray(list.data) && list.data.length === 1 && list.data[0].size === 5000, `asset list: ${JSON.stringify(list.data)}`);
      return `draft ${tag}: 3000 B uploaded, same name refused, replaced by 5000 B from upload_chunk`;
    } finally {
      try { await call("github_api", { method: "DELETE", path: `/repos/${O}/${R}/releases/${id}` }); } catch {}
    }
  }, { soft: true }); // LIMITED when the token can't write releases (Contents: write) on the sandbox
  if (process.env.GITHUB_REPOSITORY && process.env.GITHUB_SHA) {
    // Read-only: this very workflow run is a check run of the commit it tests, so it must show as still running.
    await t("wait_for_checks (this run's own commit, read-only)", async () => {
      const [ow, rp] = process.env.GITHUB_REPOSITORY.split("/");
      const r = await call("wait_for_checks", { owner: ow, repo: rp, ref: process.env.GITHUB_SHA, timeout_s: 0, log_lines: 0 });
      ok(r.counts.total >= 1 && r.counts.pending >= 1 && r.checks.some((c) => c.kind === "check_run" && c.status !== "completed"), `own run not seen: ${JSON.stringify(r.counts)}`);
      return `${r.counts.total} checks, ${r.counts.pending} running`;
    }, { label: "wait_for_checks (own commit)" });
    // Read-only: PR #1 of this repository + a number that can't exist -> one item, one per-item error.
    await t("read_pull_requests (this repository, read-only)", async () => {
      const [ow, rp] = process.env.GITHUB_REPOSITORY.split("/");
      const r = await call("read_pull_requests", { owner: ow, repo: rp, numbers: [1, 999999], include: ["files", "reviews", "checks"], body_chars: 50 });
      const [a, b] = r.pull_requests || [];
      ok(r.requested === 2 && r.read === 1 && r.failed === 1, `totals: ${JSON.stringify({ requested: r.requested, read: r.read, failed: r.failed })}`);
      ok(a && a.number === 1 && typeof a.title === "string" && /^[0-9a-f]{40}$/.test(a.head.sha) && Array.isArray(a.files) && Array.isArray(a.reviews), "PR #1 facts/files/reviews missing");
      ok(a.checks || a.checks_error, "PR #1 has neither checks nor checks_error");
      ok(b && b.number === 999999 && /not found/.test(b.error), `bad number not reported: ${JSON.stringify(b)}`);
      ok(!a.body || a.body.length <= 50, "body not trimmed");
      return `PR #1 ${a.state}${a.merged ? " (merged)" : ""}, ${a.files.length} files; #999999 -> error`;
    }, { label: "read_pull_requests" });
    // Read-only: this repository's own overview must show its real layout.
    await t("repo_overview (this repository, read-only)", async () => {
      const [ow, rp] = process.env.GITHUB_REPOSITORY.split("/");
      const r = await call("repo_overview", selfOverviewArgs(ow, rp, process.env.GITHUB_SHA));
      ok(r.repository && r.repository.full_name === `${ow}/${rp}`, "repository facts missing");
      ok(r.last_commit && r.last_commit.sha === process.env.GITHUB_SHA, `last_commit is not this commit: ${r.last_commit && r.last_commit.sha}`);
      ok(r.tree && r.tree.files > 50 && Array.isArray(r.tree.entries), `invalid overview tree: files=${r.tree?.files}, errors=${JSON.stringify(r.errors)}`);
      for (const path of ["runner/", "runner/test/"]) {
        ok(r.tree.entries.some(e => e.path === path && e.type === "dir"),
          `outline lacks ${path}: returned=${r.tree.entries.length}, entries_truncated=${r.tree.entries_truncated || 0}, github_truncated=${!!r.tree.github_truncated}`);
      }
      ok(r.key_files && (r.key_files.ci || []).some((p) => p.endsWith("e2e-tools.yml")), "CI workflows not found");
      ok(r.key_files.readme && r.readme && r.readme.length <= 200, "README missing or not trimmed");
      ok(r.languages && r.languages.JavaScript > 50, `languages: ${JSON.stringify(r.languages)}`);
      ok(!r.errors, `errors: ${JSON.stringify(r.errors)}`);
      return `${r.tree.files} files, ${Object.keys(r.languages).length} languages, ${r.key_files.ci.length} workflows`;
    }, { label: "repo_overview" });
  }
  await t("concat_parts", async () => {
    const p1 = crypto.randomBytes(500), p2 = crypto.randomBytes(700);
    await call("write_binary", { owner: O, repo: R, branch: B, path: `x/${RUN}/j.001`, message: "e2e: part 1", content_base64: p1.toString("base64") });
    await call("write_binary", { owner: O, repo: R, branch: B, path: `x/${RUN}/j.002`, message: "e2e: part 2", content_base64: p2.toString("base64") });
    const whole = Buffer.concat([p1, p2]);
    const r = await call("concat_parts", { owner: O, repo: R, branch: B, message: "e2e: join", parts: [`x/${RUN}/j.001`, `x/${RUN}/j.002`], target: `x/${RUN}/j.bin`, expected_sha256: sha256(whole), delete_parts: true });
    ok(r.sha256 === sha256(whole) && r.parts_deleted, "join wrong");
  });
  // research #83 item 30: dry_run writes nothing and returns a plan; the plan applies exactly that; a moved branch makes it stale.
  await t("dry_run + plan", async () => {
    const args = { owner: O, repo: R, branch: B, message: "e2e: planned", files: [{ path: `x/${RUN}/u/plan.txt`, text: "planned\n" }] };
    const d = await call("commit_files", { ...args, dry_run: true });
    ok(d.dry_run === true && d.written === false && /^p2\./.test(d.plan || ""), `bad dry run ${JSON.stringify(d).slice(0, 160)}`);
    ok(d.files?.[0]?.change === "create" && d.files[0].blob_after === gitBlobSha(Buffer.from("planned\n")), "dry run file wrong");
    let absent = false; try { await call("read_file_any_size", { owner: O, repo: R, path: `x/${RUN}/u/plan.txt`, ref: B, as: "none" }); } catch { absent = true; }
    ok(absent, "dry run WROTE the file");
    const w = await call("commit_files", { ...args, plan: d.plan });
    ok(w.written && w.files[`x/${RUN}/u/plan.txt`]?.blob_sha === gitBlobSha(Buffer.from("planned\n")), "plan not applied as previewed");
    const p = await call("patch_text", { owner: O, repo: R, branch: B, path: `x/${RUN}/u/plan.txt`, message: "e2e: planned patch", edits: [{ old: "planned", new: "PLANNED" }], dry_run: true });
    ok(p.written === false && /-planned\n\+PLANNED/.test(p.files?.[0]?.diff || ""), "patch dry run diff wrong");
    await call("append_text", { owner: O, repo: R, branch: B, path: `x/${RUN}/u/other.txt`, message: "e2e: move branch", text: "x" });
    let stale = false; try { await call("patch_text", { owner: O, repo: R, branch: B, path: `x/${RUN}/u/plan.txt`, message: "e2e: planned patch", edits: [{ old: "planned", new: "PLANNED" }], plan: p.plan }); } catch (e) { stale = /stale plan/i.test(e.message); }
    ok(stale, "moved branch did NOT make the plan stale");
    return "preview, apply, stale refused";
  });
  // research #83 item 31: undo one commit by SHORT sha; later-changed files are kept; a second undo writes nothing.
  await t("undo_commit", async () => {
    const f = (n) => `x/${RUN}/u/${n}`;
    await call("commit_files", { owner: O, repo: R, branch: B, message: "e2e: undo base", files: [{ path: f("a.txt"), text: "one\n" }, { path: f("k.txt"), text: "k1\n" }] });
    const c = await call("commit_files", { owner: O, repo: R, branch: B, message: "e2e: to undo", files: [{ path: f("a.txt"), text: "two\n" }, { path: f("n.txt"), text: "new\n" }, { path: f("k.txt"), text: "k2\n" }] });
    await call("patch_text", { owner: O, repo: R, branch: B, path: f("k.txt"), message: "e2e: later edit", edits: [{ old: "k2", new: "k3" }] });
    const d = await call("undo_commit", { owner: O, repo: R, branch: B, commit: c.commit.slice(0, 7), dry_run: true });
    ok(d.undo_of === c.commit && d.written === false && d.plan, "short sha not resolved / no plan");
    ok(JSON.stringify(d.skipped.map((s) => s.path)) === JSON.stringify([f("k.txt")]), `skipped ${JSON.stringify(d.skipped)}`);
    const u = await call("undo_commit", { owner: O, repo: R, branch: B, commit: c.commit.slice(0, 7), plan: d.plan });
    ok(u.written && u.undone.length === 2, `undo ${JSON.stringify(u).slice(0, 200)}`);
    // Live 2026-12-04 (run 47304676753): listing by branch name right after the undo saw the OLD tree once (GitHub's
    // read-after-write lag on refs); the undo commit's own sha is exact.
    const ls = await call("list_files", { owner: O, repo: R, ref: u.commit || B, path: `x/${RUN}/u` });
    const blob = (n) => (ls.files || []).find((x) => x.path === f(n))?.git_blob_sha;
    ok(blob("a.txt") === gitBlobSha(Buffer.from("one\n")) && !blob("n.txt") && blob("k.txt") === gitBlobSha(Buffer.from("k3\n")), "tree after undo wrong");
    const again = await call("undo_commit", { owner: O, repo: R, branch: B, commit: c.commit });
    ok(again.written === false && again.already_undone.length === 2 && /nothing left to undo/.test(again.note || ""), `second undo ${JSON.stringify(again).slice(0, 200)}`);
    return "short sha, 2 restored, 1 kept, repeat = no-op";
  });
  // research #83 item 18: the sandbox is private (no wiki on GitHub Free) -> the clear "no wiki yet" answer, or a page list.
  await t("wiki", async () => {
    try { const r = await call("wiki", { owner: O, repo: R, action: "list" }); ok(Array.isArray(r.pages), "no pages array"); return `${r.pages.length} pages`; }
    catch (e) { ok(/has no wiki yet/i.test(e.message), e.message); return "no wiki yet (expected on a private Free repo)"; }
  });
  await t("read_file_padded", async () => { const r = await call("read_file_padded", { owner: O, repo: R, path: `x/${RUN}/b.bin`, ref: B }); ok(sha256(Buffer.from(r.content_base64, "base64")) === sha256(bin), "bytes differ"); ok(callLog.at(-1).bytes >= 60000, `result only ${callLog.at(-1).bytes} B`); });
  await t("update_ref", async () => {
    await call("update_ref", { owner: O, repo: R, ref: `heads/${B}-ref`, sha: main0.commit?.sha || main0.sha, create_if_missing: true });
    let refused = false;
    try { await call("update_ref", { owner: O, repo: R, ref: `heads/${B}-ref`, sha: headSha || main0.sha }); } catch (e) { refused = /fast-forward/i.test(e.message); }
    return refused ? "created; non-ff refused" : "created; ff move allowed";
  });
  await t("delete_branch", async () => {
    let refusedDefault = false;
    try { await call("delete_branch", { owner: O, repo: R, branch: "main" }); } catch (e) { refusedDefault = /default branch/i.test(e.message); }
    ok(refusedDefault, "default branch NOT refused");
    const r = await call("delete_branch", { owner: O, repo: R, branch: `${B}-ref` });
    ok(r.deleted, "not deleted");
  });
  await t("update_repository", async () => { await call("update_repository", { owner: O, repo: R, description: `THROWAWAY test repo for the custom GitHub MCP tools (e2e ${RUN}). Safe to wipe.` }); }, { soft: true });
  await t("delete_repository", async () => {
    let refused = false;
    try { await call("delete_repository", { owner: O, repo: R, confirm: "wrong" }); } catch (e) { refused = /confirm/i.test(e.message); }
    ok(refused, "wrong confirm NOT refused");
    if (!has("create_repository")) return "confirm guard ok; create_repository missing, real delete skipped";
    const tmp = `${R}-tmp-${RUN}`;
    await call("create_repository", { name: tmp, private: true, autoInit: true, description: "temporary, deleted by e2e" });
    await call("delete_repository", { owner: O, repo: tmp, confirm: `${O}/${tmp}` });
    return "created + deleted temp repo";
  }, { soft: true });

  // ---------------- #152 token choice: who the commit is authored as ----------------
  // token "user" = the owner's PAT (author = get_me's login); token "reserve" = the GitHub App (author = "<app>[bot]").
  // Own tool (commit_files) and official tool (create_or_update_file). SKIP when this server has no reserve.
  {
    let hasReserve = false;
    try { hasReserve = !!(await call("server_info")).tokens?.has_reserve; } catch {}
    const authorOf = async (sha) => JSON.stringify(await call("github_api", { path: `/repos/${O}/${R}/commits/${sha}`, fields: ["author.login", "commit.author.name"] }));
    const shaOf = (r) => r?.commit?.sha || r?.commit || r?.sha;
    const mine = String(meta.login || O);
    await t("commit_files", async () => {
      const r = await call("commit_files", { owner: O, repo: R, branch: B, message: "e2e: token user", files: [{ path: `x/${RUN}/as-user.txt`, text: "user\n" }], token: "user" });
      const a = await authorOf(shaOf(r));
      ok(a.includes(`"${mine}"`) && !/\[bot\]/.test(a), `token user authored as ${a}`);
      return `user -> ${mine}`;
    }, { label: "token user: commit author (own tool)" });
    if (!hasReserve) {
      for (const l of ["token reserve: commit author (own tool)", "token reserve: commit author (official tool)"]) results[l] = { tool: "token", status: "SKIP", ms: 0, note: "no reserve on this server (server_info.tokens.has_reserve false)" };
    } else {
      await t("commit_files", async () => {
        const r = await call("commit_files", { owner: O, repo: R, branch: B, message: "e2e: token reserve", files: [{ path: `x/${RUN}/as-reserve.txt`, text: "reserve\n" }], token: "reserve" });
        const a = await authorOf(shaOf(r));
        ok(/\[bot\]/.test(a), `token reserve authored as ${a}`);
        return a.match(/[\w.-]+\[bot\]/)?.[0];
      }, { label: "token reserve: commit author (own tool)" });
      await t("create_or_update_file", async () => {
        const r = await call("create_or_update_file", { owner: O, repo: R, branch: B, path: `x/${RUN}/as-reserve-official.txt`, content: "reserve official\n", message: "e2e: token reserve (official)", token: "reserve" });
        const a = await authorOf(r?.commit?.sha);
        ok(/\[bot\]/.test(a), `token reserve (official) authored as ${a}`);
        return a.match(/[\w.-]+\[bot\]/)?.[0];
      }, { label: "token reserve: commit author (official tool)" });
    }
    await t("token", async () => {
      try { await call("commit_files", { owner: O, repo: R, branch: B, message: "x", files: [{ path: `x/${RUN}/never.txt`, text: "x" }], token: "nobody" }); }
      catch (e) { ok(/token/i.test(e.message), e.message); return "refused"; }
      throw new Error("token \"nobody\" was NOT refused");
    }, { label: "token: bad value refused" });
  }

  // ---------------- issues / labels ----------------
  let i1, i2, i1id, i2id;
  await t("label_write", async () => { await call("label_write", { method: "create", owner: O, repo: R, name: `e2e-${RUN}`, color: "0e8a16", description: "e2e" }); await call("label_write", { method: "update", owner: O, repo: R, name: `e2e-${RUN}`, description: "e2e updated" }); });
  await t("get_label", async () => { const r = await call("get_label", { owner: O, repo: R, name: `e2e-${RUN}` }); ok(JSON.stringify(r).includes(`e2e-${RUN}`), "label missing"); });
  await t("list_label", async () => { await call("list_label", { owner: O, repo: R }); });
  await t("issue_write", async () => {
    const a = await call("issue_write", { method: "create", owner: O, repo: R, title: `e2e ${RUN} parent`, body: "e2e parent", labels: [`e2e-${RUN}`] });
    const b = await call("issue_write", { method: "create", owner: O, repo: R, title: `e2e ${RUN} child`, body: "e2e child" });
    i1 = a.number ?? Number(String(a.url || "").split("/").pop()); i2 = b.number ?? Number(String(b.url || "").split("/").pop());
    i1id = Number(a.id) || undefined; i2id = Number(b.id) || undefined;
    ok(i1 && i2, `no issue numbers (${JSON.stringify(a).slice(0, 120)})`);
    await call("issue_write", { method: "update", owner: O, repo: R, issue_number: i2, body: "e2e child (updated)" });
    return `#${i1}, #${i2}; no form`;
  });
  let commentId;
  await t("add_issue_comment", async () => { const r = await call("add_issue_comment", { owner: O, repo: R, issue_number: i1, body: "e2e comment" }); commentId = r.id || Number(String(r.url || "").split("-").pop()); });
  await t("update_issue_comment", async () => { ok(commentId, "no comment id"); await call("update_issue_comment", { owner: O, repo: R, comment_id: commentId, body: "e2e comment (edited)" }); });
  await t("read_issue_comments", async () => {
    // research #83 item 21: a second comment, then the filters (contains / authors / exclude_authors / newest+limit).
    ok(i1 && commentId, "needs the e2e issue and its comment");
    await call("add_issue_comment", { owner: O, repo: R, issue_number: i1, body: `e2e second ${RUN}` });
    // #125: on the App reserve the comments are by "<app>[bot]", not get_me's login: use the author GitHub recorded
    const first = await call("read_issue_comments", { owner: O, repo: R, number: i1, limit: 1 });
    const me = String((first.comments && first.comments[0] && first.comments[0].author) || meta.login || O);
    const all = await call("read_issue_comments", { owner: O, repo: R, number: i1, authors: [me] });
    ok(all.scanned >= 2 && all.matched >= 2 && all.returned === all.comments.length, `authors: ${JSON.stringify(all).slice(0, 200)}`);
    const hit = await call("read_issue_comments", { owner: O, repo: R, number: i1, contains: "(EDITED)" });
    ok(hit.matched === 1 && hit.comments.length === 1, `contains (case-insensitive): ${JSON.stringify(hit).slice(0, 200)}`);
    const none = await call("read_issue_comments", { owner: O, repo: R, number: i1, exclude_authors: [me] });
    ok(none.matched === 0 && none.comments.length === 0, `exclude_authors: ${JSON.stringify(none).slice(0, 200)}`);
    const last = await call("read_issue_comments", { owner: O, repo: R, number: i1, sort: "newest", limit: 1 });
    ok(last.returned === 1 && last.more_matched === true && JSON.stringify(last.comments[0]).includes(`e2e second ${RUN}`), `newest+limit: ${JSON.stringify(last).slice(0, 200)}`);
    return `${all.scanned} comments; contains 1, exclude 0, newest+limit 1`;
  });
  await t("milestones", async () => {
    // research #83 item 19: create -> update -> close -> list -> delete. A date-only due_on must stay on that day
    // (live 2026-12-04: sent as 00:00 UTC GitHub stored the day before; the tool now sends 12:00 UTC).
    const title = `e2e ${RUN} milestone`;
    const c = await call("milestones", { owner: O, repo: R, action: "create", title, description: "e2e", due_on: "2026-12-31" });
    const n = c.milestone && c.milestone.number;
    ok(n && String(c.milestone.due_on).startsWith("2026-12-31"), `create / due date: ${JSON.stringify(c).slice(0, 200)}`);
    try {
      const u = await call("milestones", { owner: O, repo: R, action: "update", number: n, due_on: "2027-01-05", title: `${title} (u)` });
      ok(String(u.milestone.due_on).startsWith("2027-01-05") && u.milestone.title === `${title} (u)`, `update: ${JSON.stringify(u).slice(0, 200)}`);
      const cl = await call("milestones", { owner: O, repo: R, action: "close", number: n });
      ok(cl.milestone.state === "closed", `close: ${JSON.stringify(cl).slice(0, 160)}`);
      const l = await call("milestones", { owner: O, repo: R, action: "list", state: "closed" });
      ok(l.milestones.some((m) => m.number === n), `list closed: ${JSON.stringify(l).slice(0, 200)}`);
      let bad = false; try { await call("milestones", { owner: O, repo: R, action: "create" }); } catch (e) { bad = /title/i.test(e.message); }
      ok(bad, "create without title not refused");
    } finally {
      try { await call("milestones", { owner: O, repo: R, action: "delete", number: n }); } catch {}
    }
    const after = await call("milestones", { owner: O, repo: R, action: "list", state: "all" });
    ok(!after.milestones.some((m) => m.number === n), "milestone not deleted");
    return `#${n}: due 2026-12-31 kept, update/close/list/delete`;
  }, { soft: true }); // LIMITED when the token can't write issues on the sandbox
  await t("create_repository_from_template", async () => {
    // research #83 item 23: the sandbox is not a template -> refused; then a temporary repository is made a template,
    // a second temporary repository is generated from it, and both are deleted.
    let refused = false;
    try { await call("create_repository_from_template", { template_owner: O, template_repo: R, name: `${R}-tpl-x-${RUN}` }); } catch (e) { refused = /not marked as a template/i.test(e.message); }
    ok(refused, "non-template repository not refused");
    if (!has("create_repository")) return "non-template refused; create_repository missing, real copy skipped";
    const tpl = `${R}-tpl-${RUN}`, copy = `${R}-tplcopy-${RUN}`;
    await call("create_repository", { name: tpl, private: true, autoInit: true, description: "temporary template, deleted by e2e" });
    try {
      await call("update_repository", { owner: O, repo: tpl, is_template: true });
      const r = await call("create_repository_from_template", { template_owner: O, template_repo: tpl, name: copy, description: "temporary copy, deleted by e2e" });
      ok(r.created && r.full_name === `${O}/${copy}` && r.private === true, `generate: ${JSON.stringify(r).slice(0, 200)}`);
      return `non-template refused; ${tpl} -> ${copy} (private)`;
    } finally {
      for (const n of [copy, tpl]) { try { await call("delete_repository", { owner: O, repo: n, confirm: `${O}/${n}` }); } catch {} }
    }
  }, { soft: true }); // LIMITED when the token lacks Administration: write (create/delete repositories)
  await t("issue_read", async () => { for (const m of ["get", "get_comments", "get_labels", "get_sub_issues"]) await call("issue_read", { method: m, owner: O, repo: R, issue_number: i1 }); return "get, comments, labels, sub_issues"; });
  await t("list_issues", async () => { await call("list_issues", { owner: O, repo: R, state: "OPEN" }); });
  await t("search_issues", async () => { await call("search_issues", { query: `e2e ${RUN}`, owner: O, repo: R }); }, { soft: true });
  await t("list_issue_types", async () => { await call("list_issue_types", { owner: O }); }, { soft: true });
  await t("sub_issue_write", async () => {
    let cid = i2id;
    if (!cid) { const child = await call("issue_read", { method: "get", owner: O, repo: R, issue_number: i2 }); cid = Number(child.id || child.issue?.id); }
    ok(cid, "no numeric id for the child issue");
    await call("sub_issue_write", { method: "add", owner: O, repo: R, issue_number: i1, sub_issue_id: cid });
    await call("sub_issue_write", { method: "remove", owner: O, repo: R, issue_number: i1, sub_issue_id: cid });
  });
  await t("sub_issues", async () => {
    await call("sub_issues", { owner: O, repo: R, issue_number: i1, action: "add", sub_issue_number: i2 });
    const r = await call("sub_issues", { owner: O, repo: R, issue_number: i1, action: "list" });
    const bytes = callLog.at(-1).bytes;
    await call("sub_issues", { owner: O, repo: R, issue_number: i1, action: "remove", sub_issue_number: i2 });
    ok(bytes < 2000, `list output ${bytes} B for 1 child (not lean)`);
    return `list = ${bytes} B for 1 child`;
  });
  await t("issue_dependencies", async () => {
    let vague = "";
    try { await call("issue_dependencies", { owner: O, repo: R, issue_number: i1, action: "add" }); } catch (e) { vague = e.message; }
    await call("issue_dependencies", { owner: O, repo: R, issue_number: i1, action: "add_blocked_by", blocking_issue_number: i2 });
    await call("issue_dependencies", { owner: O, repo: R, issue_number: i1, action: "list_blocked_by" });
    const bytes = callLog.at(-1).bytes;
    await call("issue_dependencies", { owner: O, repo: R, issue_number: i1, action: "remove_blocked_by", blocking_issue_number: i2 });
    ok(bytes < 2000, `list output ${bytes} B for 1 link (not lean)`);
    return `list = ${bytes} B for 1 link; bad action says: "${vague.slice(0, 60)}"`;
  });

  // ---------------- pull requests ----------------
  let pr;
  await t("create_pull_request", async () => { const r = await call("create_pull_request", { owner: O, repo: R, title: `e2e ${RUN}`, head: B, base: "main", body: "e2e test PR" }); pr = r.number ?? Number(String(r.url || r.html_url || "").split("/").pop()); ok(pr, `no PR number (${JSON.stringify(r).slice(0, 120)})`); return `#${pr}; no form`; });
  await t("pull_request_read get_check_runs", async () => { await call("pull_request_read", { method: "get_check_runs", owner: O, repo: R, pullNumber: pr }); }, { soft: true, label: "pull_request_read get_check_runs" });
  await t("pull_request_read", async () => { const m = ["get", "get_files", "get_diff", "get_status", "get_commits", "get_reviews", "get_comments", "get_review_comments"]; const bad = []; for (const x of m) { let err = null; for (let i = 0; i < 2; i++) { try { await call("pull_request_read", { method: x, owner: O, repo: R, pullNumber: pr }); err = null; break; } catch (e) { err = e; await sleep(3000); } } if (err) bad.push(`${x}: ${err.message.slice(0, 160)}`); /* #125: one retry - a fresh PR's files can briefly fail */ } ok(!bad.length, bad.join("; ")); return `${m.length} methods`; });
  await t("update_pull_request", async () => { await call("update_pull_request", { owner: O, repo: R, pullNumber: pr, title: `e2e ${RUN} (edited)` }); });
  // #159 batch 3: asks Copilot to review the throwaway test PR (harmless there); LIMITED without Copilot on the account.
  await t("request_copilot_review", async () => { await call("request_copilot_review", { owner: O, repo: R, pullNumber: pr }); }, { soft: true });
  await t("list_pull_requests", async () => { await call("list_pull_requests", { owner: O, repo: R, state: "open" }); });
  await t("search_pull_requests", async () => { await call("search_pull_requests", { query: `e2e ${RUN}`, owner: O, repo: R }); }, { soft: true });
  await t("pull_request_review_write", async () => {
    await call("pull_request_review_write", { method: "create", owner: O, repo: R, pullNumber: pr });
    await call("add_comment_to_pending_review", { owner: O, repo: R, pullNumber: pr, path: `x/${RUN}/p1.md`, body: "e2e line comment", line: 1, side: "RIGHT", subjectType: "LINE" });
    await call("pull_request_review_write", { method: "submit_pending", owner: O, repo: R, pullNumber: pr, event: "COMMENT", body: "e2e review" });
    return "pending -> line comment -> submitted";
  }, { label: "pull_request_review_write + add_comment_to_pending_review" });
  await t("update_pull_request_branch", async () => { try { await call("update_pull_request_branch", { owner: O, repo: R, pullNumber: pr }); } catch (e) { ok(/up.to.date|422|no new commits/i.test(e.message), e.message); return "already up to date"; } });
  // update_pull_request_branch is asynchronous on GitHub (202, merge happens in the background), so a merge
  // straight after it can get "405 not mergeable" while GitHub is still updating. Wait and retry a few times.
  await t("merge_pull_request", async () => {
    for (let i = 1; ; i++) {
      try { await call("merge_pull_request", { owner: O, repo: R, pullNumber: pr, merge_method: "squash" }); return i > 1 ? `merged on try ${i} (branch update was still running)` : ""; }
      catch (e) { if (i >= 8 || !/not mergeable|405|base branch was modified/i.test(e.message)) throw e; await new Promise((r) => setTimeout(r, 4000)); }
    }
  });

  // ---------------- actions (read-only, this repo's own runs are not touched) ----------------
  await t("actions_list", async () => { await call("actions_list", { method: "list_workflows", owner: O, repo: R }); });
  await t("actions_get", async () => { try { await call("actions_get", { method: "get_workflow", owner: O, repo: R, resource_id: "none.yml" }); } catch (e) { ok(/404|not found/i.test(e.message), e.message); return "404 for a missing workflow (expected)"; } });

  // ---------------- security / misc (often limited on a personal private repo) ----------------
  await t("run_secret_scanning", async () => { await call("run_secret_scanning", { owner: O, repo: R, files: ["hello world, nothing secret here"] }); }, { soft: true });
  await t("list_dependabot_alerts", async () => { await call("list_dependabot_alerts", { owner: O, repo: R }); }, { soft: true });
  await t("list_secret_scanning_alerts", async () => { await call("list_secret_scanning_alerts", { owner: O, repo: R }); }, { soft: true });
  await t("list_code_scanning_alerts", async () => { await call("list_code_scanning_alerts", { owner: O, repo: R }); }, { soft: true });
  await t("list_global_security_advisories", async () => { await call("list_global_security_advisories", { ecosystem: "npm", severity: "critical" }); }, { soft: true });
  await t("list_notifications", async () => { await call("list_notifications", { perPage: 1 }); }, { soft: true });
  await t("list_starred_repositories", async () => { await call("list_starred_repositories", { perPage: 1 }); });
  await t("projects_list", async () => { await call("projects_list", { method: "list_projects", owner: O, owner_type: "user", perPage: 1 }); }, { soft: true });
  await t("projects_get", async () => { await call("projects_get", { method: "get_project", owner: O, owner_type: "user", project_number: 1 }); }, { soft: true });
  await t("list_discussion_categories", async () => { await call("list_discussion_categories", { owner: O, repo: R }); }, { soft: true });

  // ---------------- more coverage: safe reads + reversible writes ----------------
  await t("add_reply_to_pull_request_comment", async () => {
    const rc = await call("pull_request_read", { method: "get_review_comments", owner: O, repo: R, pullNumber: pr });
    const s = JSON.stringify(rc);
    const m = s.match(/"(?:databaseId|database_id|id|ID|commentId|comment_id)"\s*:\s*"?(\d{5,})/i) || s.match(/discussion_r(\d{5,})/);
    ok(m, `no review comment id found in: ${s.slice(0, 160)}`);
    await call("add_reply_to_pull_request_comment", { owner: O, repo: R, pullNumber: pr, commentId: Number(m[1]), body: "e2e reply" });
  });
  await t("get_tag", async () => { try { await call("get_tag", { owner: O, repo: R, tag: "no-such-tag" }); } catch (e) { ok(/404|not found/i.test(e.message), e.message); return "404 (expected)"; } });
  await t("get_release_by_tag", async () => { try { await call("get_release_by_tag", { owner: O, repo: R, tag: "no-such-tag" }); } catch (e) { ok(/404|not found/i.test(e.message), e.message); return "404 (expected)"; } });
  await t("list_repository_collaborators", async () => { await call("list_repository_collaborators", { owner: O, repo: R }); }, { soft: true });
  await t("repository_ruleset_read", async () => { await call("repository_ruleset_read", { level: "repository", method: "list", owner: O, repo: R }); }, { soft: true });
  await t("custom_properties_read", async () => { await call("custom_properties_read", { level: "repository", owner: O, repo: R }); }, { soft: true });
  await t("list_gists", async () => { await call("list_gists", { perPage: 1 }); });
  await t("search_orgs", async () => { await call("search_orgs", { query: "github", perPage: 1 }); });
  // ---- #159 batch 1 (2026-12-08): read-only / dry-run tools that were never called. Live probes on the sandbox:
  // automations refuse BOTH a PAT ("Personal Access Tokens are not supported") and the reserve App token
  // ("Copilot-Integration-Id header does not match"), so they are LIMITED by design; alerts are off on the sandbox.
  await t("ui_get", async () => { const r = await call("ui_get", { method: "labels", owner: O, repo: R, verbosity: "minimal" }); ok(Array.isArray(r.labels), JSON.stringify(r).slice(0, 120)); return `${r.labels.length} labels`; });
  await t("list_issue_fields", async () => { const r = await call("list_issue_fields", { owner: O, repo: R }); ok(Array.isArray(r), JSON.stringify(r).slice(0, 120)); return `${r.length} fields`; }, { soft: true });
  await t("list_discussions", async () => { const r = await call("list_discussions", { owner: O, repo: R, perPage: 1 }); ok(r && "totalCount" in r, JSON.stringify(r).slice(0, 120)); return `${r.totalCount} discussions`; }, { soft: true });
  await t("list_automation_groups", async () => { await call("list_automation_groups", { owner: O, repo: R }); }, { soft: true });
  await t("list_available_automation_triggers", async () => { await call("list_available_automation_triggers", {}); }, { soft: true });
  await t("get_code_scanning_alert", async () => { await call("get_code_scanning_alert", { owner: O, repo: R, alertNumber: 1 }); }, { soft: true });
  await t("get_dependabot_alert", async () => { await call("get_dependabot_alert", { owner: O, repo: R, alertNumber: 1 }); }, { soft: true });
  await t("get_secret_scanning_alert", async () => { await call("get_secret_scanning_alert", { owner: O, repo: R, alertNumber: 1, hide_secret: true }); }, { soft: true });
  await t("get_code_quality_finding", async () => { await call("get_code_quality_finding", { owner: O, repo: R, findingNumber: 1 }); }, { soft: true });
  await t("get_team_members", async () => { await call("get_team_members", { org: O, team_slug: "e2e" }); }, { soft: true });
  await t("list_org_repository_security_advisories", async () => { await call("list_org_repository_security_advisories", { org: O }); }, { soft: true });
  await t("get_copilot_space", async () => { await call("get_copilot_space", { owner: O, name: "e2e-none" }); }, { soft: true });
  await t("get_notification_details", async () => {
    const l = await call("list_notifications", { perPage: 1 });
    const id = (JSON.stringify(l).match(/"id":"(\d+)"/) || [])[1];
    if (!id) return "no notification to read (inbox empty)";
    await call("get_notification_details", { notificationID: id }); return "1 read";
  }, { soft: true });
  await t("search", async () => { const r = await call("search", { query: `repo:${O}/${R} e2e`, kinds: ["repos", "code"], limit: 2 }); ok(Array.isArray(r.results), JSON.stringify(r).slice(0, 120)); return `${r.results.length} results`; });
  await t("fetch", async () => { const r = await call("fetch", { id: `${O}/${R}` }); ok(r.id && typeof r.text === "string", JSON.stringify(r).slice(0, 120)); return `${r.text.length} chars`; });
  await t("actions_cleanup", async () => { const r = await call("actions_cleanup", { owner: O, repo: R, confirm: `${O}/${R}`, dry_run: true, keep_latest: 5 }); ok(r.dry_run === true && r.deleted_runs === 0, JSON.stringify(r).slice(0, 160)); return `dry run: ${r.candidates} candidates`; });
  await t("semantic_issue_similarity_search", async () => { await call("semantic_issue_similarity_search", { owner: O, repo: R, issue_number: i1 }); }, { soft: true });
  await t("check_dependency_vulnerabilities", async () => { await call("check_dependency_vulnerabilities", { owner: O, repo: R, dependencies: [{ name: "lodash", version: "4.17.20", ecosystem: "npm" }] }); }, { soft: true });
  await t("get_global_security_advisory", async () => {
    const l = await call("list_global_security_advisories", { ecosystem: "npm", severity: "critical" });
    const g = JSON.stringify(l).match(/GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}/);
    ok(g, "no GHSA id in the list");
    await call("get_global_security_advisory", { ghsaId: g[0] });
  });
  // 2026-12-11: the newer official issue tools (never called before; find_duplicate / artifacts on the e2e issue)
  await t("find_duplicate", async () => {
    const r = await call("find_duplicate", { owner: O, repo: R, issue_number: i1 });
    ok(Array.isArray(r) || Array.isArray(r?.candidates), `not a list: ${JSON.stringify(r).slice(0, 120)}`);
    return `${(Array.isArray(r) ? r : r.candidates).length} candidate(s)`;
  }, { soft: true });
  await t("issue_artifact_write + issue_artifact_read", async () => {
    const c = await call("issue_artifact_write", { owner: O, repo: R, issue_number: i1, method: "create", type: "generic", name: `e2e-${RUN}`, body: "e2e artifact" });
    const n = c?.artifact?.number;
    ok(n, `create: ${JSON.stringify(c).slice(0, 120)}`);
    try {
      const l = await call("issue_artifact_read", { owner: O, repo: R, issue_number: i1, method: "list" });
      ok((l?.list?.artifacts || []).some((a) => a.number === n), `list: ${JSON.stringify(l).slice(0, 120)}`);
      const g = await call("issue_artifact_read", { owner: O, repo: R, issue_number: i1, method: "get", artifact_number: n });
      ok(g?.artifact?.body === "e2e artifact", `get: ${JSON.stringify(g).slice(0, 120)}`);
    } finally {
      await call("issue_artifact_write", { owner: O, repo: R, issue_number: i1, method: "delete", artifact_number: n });
    }
    return "create, list, get, delete";
  }, { soft: true, label: "issue_artifact_write + issue_artifact_read" });
  await t("pull_request_artifact_read", async () => {
    const r = await call("pull_request_artifact_read", { owner: O, repo: R, pull_number: pr, method: "list" });
    return `listed (${JSON.stringify(r).length} B)`;
  }, { soft: true }); // LIMITED while GitHub's pull_request_artifacts_api rollout misses the repo (404)
  await t("pull_request_artifact_write", async () => {
    // upsert only: delete needs an elicitation form the e2e client does not answer; the sandbox PR is throwaway
    await call("pull_request_artifact_write", { owner: O, repo: R, pull_number: pr, method: "upsert", name: `e2e-${RUN}`, body: "e2e" });
    return "upsert";
  }, { soft: true });
  await t("list_repository_security_advisories", async () => { await call("list_repository_security_advisories", { owner: O, repo: R }); }, { soft: true });
  await t("star_repository + unstar_repository", async () => { await call("star_repository", { owner: O, repo: R }); await call("unstar_repository", { owner: O, repo: R }); }, { soft: true, label: "star_repository + unstar_repository" }); // 403 = PAT lacks the account permission "Starring"
  let logJob;
  await t("get_job_logs", async () => {
    // Ask for completed runs: right after a runner restart the newest runs are all still in progress.
    const runs = await call("actions_list", { method: "list_workflow_runs", owner: O, repo: process.env.GITHUB_REPOSITORY?.split("/")[1] || "github-mcp", perPage: 10, workflow_runs_filter: { status: "completed" } });
    const done = arr(runs).filter((x) => x.status === "completed");
    ok(done.length, "no completed run");
    // A completed run can have NO jobs (a broken workflow file on any branch gives a "workflow file issue" run, 2026-12-12):
    // take the newest completed run that has one.
    let job;
    for (const d of done.slice(0, 10)) {
      const jobs = await call("actions_list", { method: "list_workflow_jobs", owner: O, repo: process.env.GITHUB_REPOSITORY?.split("/")[1] || "github-mcp", resource_id: String(d.id) });
      job = (jobs.jobs?.jobs || jobs.jobs || [])[0];
      if (job) break;
    }
    ok(job, "no job in the newest completed runs");
    logJob = job.id;
    await call("get_job_logs", { owner: O, repo: process.env.GITHUB_REPOSITORY?.split("/")[1] || "github-mcp", job_id: job.id, return_content: false });
  });
  await t("actions_run_trigger", async () => { try { await call("actions_run_trigger", { method: "run_workflow", owner: O, repo: R, workflow_id: "no-such.yml", ref: "main" }); } catch (e) { ok(/404|not found/i.test(e.message), e.message); return "404 for a missing workflow (expected; nothing ran)"; } });
  await t("get_automations_configuration_for_repository", async () => { await call("get_automations_configuration_for_repository", { owner: O, repo: R }); }, { soft: true });
  await t("list_automations", async () => { await call("list_automations", { owner: O, repo: R }); }, { soft: true });
  await t("list_available_automation_tools", async () => { await call("list_available_automation_tools", {}); }, { soft: true });
  await t("wake_runner", async () => { await call("wake_runner", {}); });

  // ---- #159 batch 2 (2026-12-08). Live probes 10:03-10:10 UTC: gists 403 (PAT has no "Gists" permission), ruleset 403
  // (private repo needs Pro), custom properties 404 (no org schema), copilot task 400 (needs a Copilot token);
  // fork + delete_repository PASS. Discussions: GraphQL mutations are off on this server, so the test cannot create
  // a discussion itself; it uses the first existing one in the sandbox (owner creates it once) or reports LIMITED.
  await t("create_gist", async () => {
    const g = await call("create_gist", { filename: `e2e-${RUN}.txt`, content: `e2e ${RUN}`, description: "github-mcp e2e (auto-deleted)", public: false });
    const gid = g?.id || (JSON.stringify(g).match(/gist\.github\.com\/(?:[^/"]+\/)?([0-9a-f]{20,})/) || [])[1];
    ok(gid, JSON.stringify(g).slice(0, 160));
    try {
      await call("get_gist", { gist_id: gid });
      await call("update_gist", { gist_id: gid, filename: `e2e-${RUN}.txt`, content: "updated" });
    } finally { try { await call("github_api", { method: "DELETE", path: `/gists/${gid}` }); } catch {} }
    return "create/get/update/delete";
  }, { soft: true });
  await t("list_gists", async () => { await call("list_gists", { perPage: 1 }); }, { soft: true });
  await t("fork_repository + delete_repository", async () => {
    const FR = "Spoon-Knife";
    const info = async () => { try { return (await call("github_api", { method: "GET", path: `/repos/${O}/${FR}`, fields: ["fork", "parent"] })).data; } catch { return null; } };
    const before = await info();
    ok(!before || (before.fork && before.parent?.full_name === "octocat/Spoon-Knife"), `${O}/${FR} exists and is not our test fork; refusing to touch it`);
    await call("fork_repository", { owner: "octocat", repo: FR });
    let d = null;
    for (let i = 0; i < 15 && !d; i++) { d = await info(); if (!d) await sleep(2000); }
    ok(d && d.fork && d.parent?.full_name === "octocat/Spoon-Knife", "fork did not appear: " + JSON.stringify(d));
    const del = await call("delete_repository", { owner: O, repo: FR, confirm: `${O}/${FR}` });
    ok(del.deleted === true, JSON.stringify(del).slice(0, 160));
    return "forked octocat/Spoon-Knife, verified parent, deleted";
  }, { label: "fork_repository + delete_repository" });
  await t("create_repository_ruleset", async () => { await call("create_repository_ruleset", { level: "repository", owner: O, repo: R, name: `e2e-${RUN}`, enforcement: "disabled", rules: [{ type: "deletion" }], conditions: { ref_name: { include: ["refs/heads/e2e-none"], exclude: [] } } }); }, { soft: true });
  await t("custom_properties_write", async () => { await call("custom_properties_write", { level: "repository", owner: O, repo: R, properties: [{ property_name: "e2e_probe", value: "x" }] }); }, { soft: true });
  await t("get_copilot_task_status", async () => { await call("get_copilot_task_status", { task_id: "00000000-0000-0000-0000-000000000000" }); }, { soft: true });
  await t("discussion tools", async () => {
    const l = await call("list_discussions", { owner: O, repo: R, perPage: 1 });
    const d = (l?.discussions || [])[0];
    if (!d) throw new Error("fixture missing: create one discussion in the sandbox once (GraphQL writes are off, so the test cannot)");
    const num = d.number;
    await call("get_discussion", { owner: O, repo: R, discussionNumber: num });
    await call("get_discussion_comments", { owner: O, repo: R, discussionNumber: num, perPage: 1 });
    const a = await call("discussion_comment_write", { method: "add", owner: O, repo: R, discussionNumber: num, body: `e2e ${RUN} (auto-deleted)` });
    const nid = (JSON.stringify(a).match(/"(DC_[A-Za-z0-9_-]+)"/) || [])[1];
    ok(nid, "no comment node id in: " + JSON.stringify(a).slice(0, 160));
    try { await call("discussion_comment_write", { method: "update", commentNodeID: nid, body: `e2e ${RUN} updated` }); }
    finally { await call("discussion_comment_write", { method: "delete", commentNodeID: nid }); }
    return `discussion #${num}: get, comments, add/update/delete`;
  }, { soft: true, label: "discussion tools" });

  // ---- #159 batch 3 (2026-12-09). Live probes 08:30 UTC with ids that do not exist, so nothing can change:
  // automation / Copilot reads 400 ("Personal Access Tokens are not supported"), session events "rejected",
  // alert updates 403/404 (Dependabot / code / secret scanning off in the sandbox), projects_write 404 (no project
  // 999999), update_gist 404 (no such gist), repo watch 403 (PAT has no Watching permission). get_gist reads
  // octocat's public hello-world gist; search_job_log reads the job get_job_logs found; github = the gateway tool.
  const own = process.env.GITHUB_REPOSITORY?.split("/")[1] || "github-mcp";
  await t("search_job_log", async () => {
    ok(logJob, "no job from the get_job_logs test");
    const r = await call("search_job_log", { owner: O, repo: own, job_id: logJob, pattern: ".", context: 0, max_matches: 1 });
    ok(r.log_lines_total > 0 && r.matches === 1, JSON.stringify(r).slice(0, 160));
    return `${r.log_lines_total} log lines`;
  });
  // fetch_url (PR #347) in send mode: downloads a 13-byte public file and returns it inline; nothing is written anywhere.
  await t("fetch_url", async () => {
    const r = await call("fetch_url", { url: "https://raw.githubusercontent.com/octocat/Hello-World/master/README", mode: "send" });
    const buf = Buffer.from(r.content_base64 || "", "base64");
    const h = crypto.createHash("sha256").update(buf).digest("hex");
    ok(r.status === "done" && r.bytes === buf.length && buf.length > 0 && h === r.sha256 && r.next_offset == null, JSON.stringify(r).slice(0, 200));
    return `send mode, ${r.bytes} bytes, sha256 ok (nothing written)`;
  });
  await t("github", async () => { const r = await call("github", { find: "gist", limit: 3 }); ok(JSON.stringify(r).includes("gist"), JSON.stringify(r).slice(0, 160)); return "find: gist"; });
  await t("get_gist", async () => { const g = await call("get_gist", { gist_id: "6cad326836d38bd3a7ae" }); ok(g.id === "6cad326836d38bd3a7ae", JSON.stringify(g).slice(0, 160)); return "octocat public gist"; });
  const expect404 = async (name, args) => { try { await call(name, args); } catch (e) { ok(/404/.test(e.message), e.message); return "404 for a missing id (expected; nothing changed)"; } throw new Error("call on a missing id succeeded"); };
  await t("update_gist", () => expect404("update_gist", { gist_id: "0000000000000000000000000000e2e0", filename: "x.txt", content: "x" }));
  for (const [name, args] of [
    ["get_automation", { owner: O, repo: R, automation_id: "e2e-none" }],
    ["get_automation_group", { owner: O, repo: R, group_id: "e2e-none" }],
    ["get_automation_revision", { owner: O, repo: R, automation_id: "e2e-none", revision_id: "e2e-none" }],
    ["list_automation_revisions", { owner: O, repo: R, automation_id: "e2e-none", perPage: 1 }],
    ["get_copilot_session_events", { session_id: "00000000-0000-0000-0000-000000000000", page_size: 1 }],
    ["update_dependabot_alert", { owner: O, repo: R, alertNumber: 999999, state: "open" }],
    ["update_code_scanning_alert", { owner: O, repo: R, alertNumber: 999999, state: "open" }],
    ["update_secret_scanning_alert", { owner: O, repo: R, alertNumber: 999999, state: "open" }],
    ["projects_write", { method: "delete_project_item", owner: O, owner_type: "user", project_number: 999999, item_id: 1 }],
    ["manage_repository_notification_subscription", { owner: O, repo: R, action: "watch" }],
  ]) await t(name, async () => { await call(name, args); }, { soft: true });

  // ---------------- clean-up (issues closed, label deleted, test branch deleted) ----------------
  const cleanup = [];
  for (const n of [i1, i2].filter(Boolean)) { try { await call("issue_write", { method: "update", owner: O, repo: R, issue_number: n, state: "closed" }); cleanup.push(`closed #${n}`); } catch (e) { cleanup.push(`close #${n} failed`); } }
  try { await call("label_write", { method: "delete", owner: O, repo: R, name: `e2e-${RUN}` }); cleanup.push("label deleted"); } catch { cleanup.push("label delete failed"); }
  try { await call("delete_branch", { owner: O, repo: R, branch: B }); cleanup.push("branch deleted"); } catch (e) { cleanup.push(/not found/i.test(e.message) ? "branch already gone" : "branch delete failed"); }
  // The test PR is merged into the sandbox's main: remove this run's folders again, or main grows every run
  // (70 leftover run folders pushed get_repository_tree past its ~500-entry cap on 2026-12-04).
  try {
    const gone = [];
    for (const dir of [`x/${RUN}`, `x/${RUN}-dl`]) {
      try { const ls = await call("list_files", { owner: O, repo: R, ref: "main", path: dir, fields: ["path", "type"] }); gone.push(...(ls.files || []).filter((f) => f.type === "file" /* list_files types: file | folder */).map((f) => f.path)); } catch {}
    }
    if (gone.length) { await call("commit_files", { owner: O, repo: R, branch: "main", message: `e2e ${RUN}: remove this run's merged test files`, files: gone.map((p) => ({ path: p, delete: true })) }); }
    cleanup.push(`main: ${gone.length} test files removed`);
  } catch (e) { cleanup.push("main cleanup failed"); }

  // ---------------- report ----------------
  const tested = new Set(Object.values(results).flatMap((r) => [r.tool, ...String(r.tool).split(/\s*\+\s*/)]));
  for (const c of callLog) tested.add(c.tool);
  // #159 batch 3: tools this matrix leaves out ON PURPOSE, with the reason (shown separately from real gaps).
  const ON_PURPOSE = {
    ...Object.fromEntries(["git_session_open", "git_session_write", "git_run", "git_push", "git_session_close", "git_branch_transfer"].map((n) => [n, "e2e-git"])),
    gh_run: "e2e-gh",
    ...Object.fromEntries(["create_automation", "update_automation", "delete_automation", "run_automation", "create_automation_group", "add_automation_to_group", "remove_automation_from_group", "assign_copilot_to_issue", "assign_copilot_to_issue_with_intent"].map((n) => [n, "Copilot write: needs a Copilot user token, would start real automations / agent sessions"])),
    ...Object.fromEntries(["dismiss_notification", "mark_all_notifications_read", "manage_notification_subscription"].map((n) => [n, "changes the owner's real notification inbox"])),
  };
  const untested = all.filter((n) => !tested.has(n) && !ON_PURPOSE[n]);
  const onPurpose = all.filter((n) => !tested.has(n) && ON_PURPOSE[n]).map((n) => `${n} (${ON_PURPOSE[n]})`);
  const counts = {};
  for (const r of Object.values(results)) counts[r.status] = (counts[r.status] || 0) + 1;
  const out = {
    ...meta, total_seconds: Math.round((Date.now() - t0) / 1000), counts,
    tools_called: [...tested].filter((n) => all.includes(n)).length, untested_count: untested.length, untested, not_called_on_purpose: onPurpose,
    biggest_results: [...callLog].sort((a, b) => b.bytes - a.bytes).slice(0, 5), cleanup, results,
  };
  fs.mkdirSync("e2e", { recursive: true });
  fs.writeFileSync("e2e/tools-result.json", JSON.stringify(out, null, 1));
  const md = [`### custom GitHub MCP - tool matrix (${meta.repo}, run ${RUN})`, "",
    `Tools listed: ${all.length} · called: ${out.tools_called} · ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(" · ")} · ${out.total_seconds} s`, "",
    "| test | status | ms | note |", "|---|---|---|---|",
    ...Object.entries(results).map(([k, r]) => `| ${k} | ${r.status} | ${r.ms} | ${(r.note || "").replace(/\|/g, "/")} |`), "",
    `Not called (${untested.length}): ${untested.join(", ") || "none"}`, "",
    `Not called on purpose (${onPurpose.length}): ${onPurpose.join(", ") || "none"}`, "", `Clean-up: ${cleanup.join(", ")}`];
  fs.writeFileSync("e2e/tools-result.md", md.join("\n") + "\n");
  console.log(md.join("\n"));
  if (counts.RATE) console.log(`::warning::${counts.RATE} test(s) hit GitHub throttling (RATE); re-run later to cover them.`);
  if (counts.FAIL) process.exitCode = 1;
}

main().catch((e) => { console.error("e2e-tools crashed:", e.message); process.exit(3); });
