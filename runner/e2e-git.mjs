#!/usr/bin/env node
// custom GitHub MCP - live test of git sessions (runner 0.11.0), as an MCP client through this deployment's Worker.
// Writes ONLY to the throwaway repository E2E_REPO (default mcp-tool-sandbox): a temporary branch + tag named
// e2e-git-<run>, both deleted at the end (an LFS object may stay in the repo's LFS storage; it is a few bytes).
// Checks: executable file pushed as mode 100755, annotated tag, merge commit with two parents, Git LFS pointer,
// workflow commit refused, git push / rebase -x refused inside git_run. No secrets or file contents are printed.
import fs from "node:fs";

const W = String(process.env.WORKER_URL || "").replace(/\/+$/, "");
const KEY = String(process.env.MCP_KEY || "").split(/[\s,]+/).filter(Boolean)[0];
const O = process.env.E2E_OWNER || process.env.GITHUB_REPOSITORY_OWNER;
const R = process.env.E2E_REPO || "mcp-tool-sandbox";
if (!/sandbox/i.test(R) || R === String(process.env.GITHUB_REPOSITORY || "").split("/")[1]) {
  console.error("E2E_REPO must be a throwaway repository whose name contains \"sandbox\""); process.exit(2);
}
if (!W || !KEY || !O) { console.error("WORKER_URL, MCP_KEY and GITHUB_REPOSITORY_OWNER (or E2E_OWNER) are required"); process.exit(2); }
const RUN = String(process.env.GITHUB_RUN_ID || Date.now()).slice(-8);
const BR = `e2e-git-${RUN}`, BR2 = `e2e-git-${RUN}-side`, TAG = `e2e-git-${RUN}-v1`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let id = 0;

async function rpc(method, params) {
  const res = await fetch(`${W}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", authorization: ["Bearer", KEY].join(" ") },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    signal: AbortSignal.timeout(170000),
  });
  const text = await res.text();
  const data = text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).pop() || text;
  try { return JSON.parse(data); } catch { return { error: { message: `http ${res.status}: ${text.slice(0, 200)}` } }; }
}
const textOf = (r) => (r.result?.content || []).map((c) => c.text || "").join("\n") || (r.error && r.error.message) || "";
async function tool(name, args) {
  for (let i = 0; i < 16; i++) {
    const r = await rpc("tools/call", { name, arguments: args });
    if (r.result?.isError && /^RUNNER_STARTING/.test(textOf(r))) { await rpc("tools/call", { name: "wake_runner", arguments: {} }); await sleep(15000); continue; }
    return r;
  }
  throw new Error("runner did not come up");
}
const json = (r) => { try { return JSON.parse(textOf(r)); } catch { return null; } };
const ok = (r) => !!(r && r.result && !r.result.isError);
const results = [];
const check = (name, pass, detail = "") => { results.push({ name, ok: !!pass, detail: String(detail) }); console.log(`${pass ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`); };
async function run(sid, args) {
  const r = await tool("git_run", { session_id: sid, args });
  const j = json(r);
  if (!ok(r) || !j || j.exit_code !== 0) throw new Error(`git ${args.join(" ")} failed: ${(j && j.stderr) || textOf(r)}`.slice(0, 300));
  return j;
}
const api = async (args) => json(await tool("github_api", args));

let sid = null;
try {
  await tool("wake_runner", {});
  const list = await rpc("tools/list", {});
  // Prefix listing (#102) lists only a few tools: complete the catalogue (with schemas) through github_tools.
  { const shown = list.result?.tools || []; let all = []; try { all = JSON.parse((await rpc("tools/call", { name: "github_tools", arguments: { limit: 200 } })).result.content[0].text).tools || []; } catch {} const miss = all.map((t) => t.name).filter((n) => !shown.some((s) => s.name === n)); for (let i = 0; i < miss.length; i += 20) { try { shown.push(...(JSON.parse((await rpc("tools/call", { name: "github_tools", arguments: { names: miss.slice(i, i + 20) } })).result.content[0].text).tools || [])); } catch {} } if (list.result) list.result.tools = shown; }
  const names = (list.result?.tools || []).map((t) => t.name);
  check("tools listed", ["git_session_open", "git_session_write", "git_run", "git_push", "git_session_close"].every((n) => names.includes(n)), `${names.length} tools`);

  const o = await tool("git_session_open", { owner: O, repo: R });
  const oj = json(o);
  sid = oj && oj.session_id;
  check("open: clone", ok(o) && !!sid, sid ? `branch ${oj.branch}, ${oj.size_mb} MB` : textOf(o).slice(0, 150));
  const base = oj.branch;

  // exec bit + annotated tag
  await run(sid, ["checkout", "-b", BR]);
  const w = await tool("git_session_write", { session_id: sid, files: [{ path: `t/${BR}/run.sh`, text: "#!/bin/sh\necho e2e\n", executable: true }] });
  check("write: executable file", ok(w) && json(w).written[0].executable === true);
  await run(sid, ["add", "-A"]);
  await run(sid, ["commit", "-m", `e2e-git ${RUN}: executable file`]);
  await run(sid, ["tag", "-a", TAG, "-m", `e2e-git ${RUN}`]);

  // merge: a side branch from the base, merged with --no-ff
  await run(sid, ["checkout", "-b", BR2, `origin/${base}`]);
  await tool("git_session_write", { session_id: sid, files: [{ path: `t/${BR}/side.txt`, text: "side\n" }] });
  await run(sid, ["add", "-A"]);
  await run(sid, ["commit", "-m", `e2e-git ${RUN}: side`]);
  await run(sid, ["checkout", BR]);
  await run(sid, ["merge", "--no-ff", "-m", `e2e-git ${RUN}: merge side`, BR2]);

  // LFS
  let lfsOk = true;
  try {
    await run(sid, ["lfs", "track", `t/${BR}/*.bin`]);
    await tool("git_session_write", { session_id: sid, files: [{ path: `t/${BR}/blob.bin`, content_base64: Buffer.from(`lfs payload ${RUN}\n`).toString("base64") }] });
    await run(sid, ["add", "-A"]);
    await run(sid, ["commit", "-m", `e2e-git ${RUN}: lfs`]);
  } catch (e) { lfsOk = false; check("lfs: track + commit", false, e.message); }

  const p = await tool("git_push", { session_id: sid, owner: O, repo: R, branch: BR, tags: [TAG] });
  const pj = json(p);
  check("push: branch + tag", ok(p) && pj && pj.pushed, ok(p) ? `commit ${pj.commit.slice(0, 7)}, lfs ${pj.lfs_uploaded}` : textOf(p).slice(0, 200));

  const tree = await api({ path: `/repos/${O}/${R}/git/trees/${BR}`, query: { recursive: 1 } });
  const entry = tree && tree.data && tree.data.tree && tree.data.tree.find((e) => e.path === `t/${BR}/run.sh`);
  check("exec bit on GitHub = 100755", entry && entry.mode === "100755", entry ? entry.mode : "not found");
  const tref = await api({ path: `/repos/${O}/${R}/git/ref/tags/${TAG}` });
  check("annotated tag on GitHub", tref && tref.data && tref.data.object && tref.data.object.type === "tag", tref && tref.data && tref.data.object ? tref.data.object.type : "missing");
  const recent = await api({ path: `/repos/${O}/${R}/commits`, query: { sha: BR, per_page: 5 } });
  const mc = recent && Array.isArray(recent.data) ? recent.data.find((c) => /merge side/.test(c.commit && c.commit.message)) : null;
  check("merge commit has 2 parents", mc && mc.parents.length === 2, mc ? `parents ${mc.parents.length}` : "merge commit not found");
  if (lfsOk) {
    const raw = await tool("github_api", { path: `/repos/${O}/${R}/contents/t/${BR}/blob.bin`, query: { ref: BR }, accept: "application/vnd.github.raw+json" });
    check("lfs: GitHub stores a pointer", /version https:\/\/git-lfs\.github\.com\/spec\/v1/.test(textOf(raw)), textOf(raw).slice(0, 60).replace(/\n/g, " "));
  }

  // refusals
  await tool("git_session_write", { session_id: sid, files: [{ path: ".github/workflows/e2e-x.yml", text: "on: push\n" }] });
  await run(sid, ["add", "-A"]);
  await run(sid, ["commit", "-m", "should never be pushed"]);
  const pw = await tool("git_push", { session_id: sid, owner: O, repo: R, branch: BR });
  check("refused: commit touching .github/workflows", pw.result?.isError && /workflow files are off limits/.test(textOf(pw)), textOf(pw).slice(0, 100));
  await run(sid, ["reset", "--hard", "HEAD~1"]);
  const gp = await tool("git_run", { session_id: sid, args: ["push", "origin", BR] });
  check("refused: git push inside git_run", gp.result?.isError && /not allowed/.test(textOf(gp)));
  const rx = await tool("git_run", { session_id: sid, args: ["rebase", "-x", "id", "HEAD~1"] });
  check("refused: rebase -x", rx.result?.isError && /-x/.test(textOf(rx)));
  const other = await tool("git_push", { session_id: sid, owner: O, repo: "not-this-repo", branch: BR });
  check("refused: push to another repository", other.result?.isError && /this session is/.test(textOf(other)));
} catch (e) {
  check("run", false, String(e.message || e).slice(0, 300));
} finally {
  try { if (sid) await tool("git_session_close", { session_id: sid }); } catch {}
  try { await tool("delete_branch", { owner: O, repo: R, branch: BR }); } catch {}
  try { await tool("github_api", { method: "DELETE", path: `/repos/${O}/${R}/git/refs/tags/${TAG}` }); } catch {}
}

const failed = results.filter((r) => !r.ok).length;
fs.mkdirSync("e2e", { recursive: true });
fs.writeFileSync("e2e/git-result.md", `### Git sessions test: ${results.length - failed} PASS, ${failed} FAIL\n\n| check | result | detail |\n|---|---|---|\n${results.map((r) => `| ${r.name} | ${r.ok ? "PASS" : "FAIL"} | ${r.detail.replace(/\|/g, "/")} |`).join("\n")}\n`);
process.exit(failed ? 1 : 0);
