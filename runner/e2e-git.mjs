#!/usr/bin/env node
// custom GitHub MCP - live test of git sessions (runner 0.11.0), as an MCP client through this deployment's Worker.
// Writes ONLY to the throwaway repository E2E_REPO (default mcp-tool-sandbox): a temporary branch + tag named
// e2e-git-<run>, both deleted at the end (an LFS object may stay in the repo's LFS storage; it is a few bytes).
// Checks: executable file pushed as mode 100755, annotated tag, merge commit with two parents, Git LFS pointer,
// workflow commit refused, git push / rebase -x refused inside git_run. No secrets or file contents are printed.
// #100 (runner 0.15.0): creates two private temporary repositories <E2E_REPO>-xs-<run> / -xt-<run> (deleted at the
// end) and checks git_branch_transfer history / snapshot / move + LFS, and git_session_open extra_sources.
import fs from "node:fs";
import {randomUUID} from 'node:crypto';
import {setupCall, SetupInfraError} from './e2e-git-setup.mjs';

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
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", authorization: ["Bearer", KEY].join(" "), "x-mcp-test": "1" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    signal: AbortSignal.timeout(170000),
  });
  const text = await res.text();
  if (res.status >= 500 && res.status <= 599) return {httpStatus:res.status,error:{message:`HTTP ${res.status}`}};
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
const infra=[];
const note=message=>{infra.push(message);console.warn(`::warning title=Git E2E setup::${message}`);};
const setupTool=(name,args)=>setupCall(name,()=>tool(name,args),{note});
const api=async args=>json(await setupTool('github_api',args));
async function createTemporary(name) {
  // POST can succeed despite a 5xx. Never adopt or clean up a pre-existing
  // repository: only a private repo with our unique marker is ours.
  const description=`temporary, deleted by e2e-git ${randomUUID()}`;
  const args={name,private:true,autoInit:false,description};
  const reconcile=async()=>{
    const reply=await setupTool('github_api',{path:`/repos/${O}/${name}`});
    const value=json(reply)?.data;
    if(value?.full_name?.toLowerCase()===`${O}/${name}`.toLowerCase() && value.private===true && value.description===description)
      return {result:{content:[]}};
    if(value?.full_name) throw new SetupInfraError('infra: ambiguous create; refusing to adopt an unrelated repository');
    return null;
  };
  return setupCall('create_repository',()=>tool('create_repository',args),{note,reconcile});
}

let sid = null;
const tmpRepos = [], extraSids = [];
try {
  await setupTool('wake_runner',{});
  const list = await setupCall('tools/list',()=>rpc('tools/list',{}),{note});
  // Prefix listing (#102) lists only a few tools: complete the catalogue (with schemas) through github_tools.
  {
    const shown=list.result?.tools || [];
    const catalogue=async args=>json(await setupTool('github_tools',args))?.tools || [];
    const all=await catalogue({limit:200});
    const miss=all.map(t=>t.name).filter(n=>!shown.some(s=>s.name===n));
    for(let i=0;i<miss.length;i+=20) shown.push(...await catalogue({names:miss.slice(i,i+20)}));
    if(list.result) list.result.tools=shown;
  }
  const names = (list.result?.tools || []).map((t) => t.name);
  check("tools listed", ["git_session_open", "git_session_write", "git_run", "git_push", "git_session_close", "git_branch_transfer"].every((n) => names.includes(n)), `${names.length} tools`);

  const o = await setupTool("git_session_open", { owner: O, repo: R });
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
    const raw = await setupTool("github_api", { path: `/repos/${O}/${R}/contents/t/${BR}/blob.bin`, query: { ref: BR }, accept: "application/vnd.github.raw+json" });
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
  await tool("git_session_close", { session_id: sid }); sid = null;

  // ---- #100 branch transfer between two temporary repositories (runner 0.15.0) ----
  const XS = `${R}-xs-${RUN}`, XT = `${R}-xt-${RUN}`;
  for (const n of [XS, XT]) {
    const c = await createTemporary(n);
    if (!ok(c)) throw new Error(`create_repository ${n}: ${textOf(c).slice(0, 200)}`);
    tmpRepos.push(n);
  }
  await sleep(3000);
  const xo = json(await setupTool("git_session_open", { owner: O, repo: XS }));
  const xsid = xo && xo.session_id;
  if (!xsid) throw new Error("could not open a session on the empty source repository");
  extraSids.push(xsid);
  await tool("git_session_write", { session_id: xsid, files: [{ path: "run.sh", text: "#!/bin/sh\necho xfer\n", executable: true }] });
  await run(xsid, ["add", "-A"]); await run(xsid, ["commit", "-m", "x1: executable"]);
  await tool("git_session_write", { session_id: xsid, files: [{ path: "a.txt", text: `a ${RUN}\n` }] });
  await run(xsid, ["add", "-A"]); await run(xsid, ["commit", "-m", "x2: text"]);
  await run(xsid, ["lfs", "track", "*.bin"]);
  await tool("git_session_write", { session_id: xsid, files: [{ path: "blob.bin", content_base64: Buffer.from(`xfer lfs ${RUN}\n`).toString("base64") }] });
  await run(xsid, ["add", "-A"]); await run(xsid, ["commit", "-m", "x3: lfs"]);
  const xp = await tool("git_push", { session_id: xsid, owner: O, repo: XS, branch: "xfer" });
  const xp2 = await tool("git_push", { session_id: xsid, owner: O, repo: XS, branch: "xfer-move" });
  check("transfer: source branches pushed (3 commits, exec, LFS)", ok(xp) && ok(xp2) && json(xp).lfs_uploaded, !ok(xp) ? `xfer: ${textOf(xp).slice(0, 200)}` : !ok(xp2) ? `xfer-move: ${textOf(xp2).slice(0, 200)}` : `lfs ${json(xp).lfs_uploaded}`);
  await tool("git_session_close", { session_id: xsid });
  const commitsOf = async (repo, br) => { const c = await api({ path: `/repos/${O}/${repo}/commits`, query: { sha: br, per_page: 20 } }); return c && Array.isArray(c.data) ? c.data.map((x) => x.sha) : []; };

  const h = await tool("git_branch_transfer", { source_repo: XS, source_branch: "xfer", owner: O, repo: XT });
  const hj = json(h);
  check("transfer history: done + verified", ok(h) && hj.transferred && hj.verified && hj.commits_pushed === 3 && hj.lfs_uploaded, ok(h) ? `${hj.commits_pushed} commits, lfs ${hj.lfs_uploaded}` : textOf(h).slice(0, 250));
  const sx = await commitsOf(XS, "xfer"), tx = await commitsOf(XT, "xfer");
  check("transfer history: identical commit SHAs", sx.length === 3 && sx.join() === tx.join(), `${sx.length} vs ${tx.length}`);
  const xtree = await api({ path: `/repos/${O}/${XT}/git/trees/xfer`, query: { recursive: 1 } });
  const xe = xtree && xtree.data && xtree.data.tree && xtree.data.tree.find((e) => e.path === "run.sh");
  check("transfer history: exec bit kept (100755)", xe && xe.mode === "100755", xe ? xe.mode : "missing");
  const lo = await setupTool("git_session_open", { owner: O, repo: XT, ref: "xfer" });
  const lj = json(lo);
  if (lj && lj.session_id) extraSids.push(lj.session_id);
  let lfsHere = "";
  if (ok(lo)) { const ls = await run(lj.session_id, ["lfs", "ls-files"]); lfsHere = ls.stdout.trim(); await tool("git_session_close", { session_id: lj.session_id }); }
  check("transfer history: LFS object present in the target (clone + smudge)", / \* blob\.bin/.test(lfsHere), ok(lo) ? lfsHere.slice(0, 80) : textOf(lo).slice(0, 200));
  const again = json(await tool("git_branch_transfer", { source_repo: XS, source_branch: "xfer", owner: O, repo: XT }));
  check("transfer history: second call does nothing", again && again.transferred === false);

  const sn = await tool("git_branch_transfer", { source_repo: XS, source_branch: "xfer", owner: O, repo: XT, branch: "snap", mode: "snapshot" });
  const snc = await api({ path: `/repos/${O}/${XT}/git/commits/${ok(sn) ? json(sn).target.commit : "0"}` });
  const srcTip = await api({ path: `/repos/${O}/${XS}/git/commits/${sx[0] || "0"}` });
  check("transfer snapshot: one root commit, identical tree", ok(sn) && snc && snc.data && srcTip && srcTip.data && snc.data.tree.sha === srcTip.data.tree.sha && snc.data.parents.length === 0,
    ok(sn) ? `tree ${snc && snc.data ? snc.data.tree.sha.slice(0, 7) : "?"}` : textOf(sn).slice(0, 200));

  const dflt = await tool("git_branch_transfer", { source_repo: XS, source_branch: "xfer", owner: O, repo: XT, branch: "nope", delete_source: true });
  check("refused: moving (deleting) the source's default branch", dflt.result?.isError && /default branch/.test(textOf(dflt)), textOf(dflt).slice(0, 100));
  const mv = await tool("git_branch_transfer", { source_repo: XS, source_branch: "xfer-move", owner: O, repo: XT, branch: "moved", delete_source: true });
  const gone = await setupTool("github_api", { path: `/repos/${O}/${XS}/branches/xfer-move` });
  check("transfer move: target verified, source branch deleted", ok(mv) && json(mv).source_deleted === true && /404|Not Found/i.test(textOf(gone)) && (await commitsOf(XT, "moved"))[0] === sx[0],
    ok(mv) ? `deleted ${json(mv).source_deleted}` : textOf(mv).slice(0, 200));

  const vo = await setupTool("git_session_open", { owner: O, repo: XT, extra_sources: [{ owner: O, repo: XS }] });
  const vj = json(vo);
  if (vj && vj.session_id) extraSids.push(vj.session_id);
  let viaOk = false, viaNote = textOf(vo).slice(0, 200);
  if (ok(vo)) {
    await run(vj.session_id, ["fetch", "src1", "xfer"]);
    await run(vj.session_id, ["checkout", "-b", "via", "src1/xfer"]);
    await run(vj.session_id, ["lfs", "fetch", "src1", "src1/xfer"]);
    const vp = await tool("git_push", { session_id: vj.session_id, owner: O, repo: XT, branch: "via" });
    viaOk = ok(vp) && (await commitsOf(XT, "via"))[0] === sx[0];
    viaNote = ok(vp) ? `remote ${vj.sources[0].remote}` : textOf(vp).slice(0, 200);
    await tool("git_session_close", { session_id: vj.session_id });
  }
  check("extra_sources: fetch src1 + push = same history", viaOk, viaNote);
} catch (e) {
  check(e instanceof SetupInfraError ? 'infra' : 'run', false, String(e.message || e).slice(0, 300));
} finally {
  try { if (sid) await tool("git_session_close", { session_id: sid }); } catch {}
  for (const x of extraSids) { try { await tool("git_session_close", { session_id: x }); } catch {} }
  for (const n of tmpRepos) { try { await tool("delete_repository", { owner: O, repo: n, confirm: `${O}/${n}` }); } catch {} }
  try { await tool("delete_branch", { owner: O, repo: R, branch: BR }); } catch {}
  try { await tool("github_api", { method: "DELETE", path: `/repos/${O}/${R}/git/refs/tags/${TAG}` }); } catch {}
}

const failed = results.filter((r) => !r.ok).length;
fs.mkdirSync("e2e", { recursive: true });
fs.writeFileSync("e2e/git-result.md", `### Git sessions test: ${results.length - failed} PASS, ${failed} FAIL\n\n| check | result | detail |\n|---|---|---|\n${results.map((r) => `| ${r.name} | ${r.ok ? "PASS" : "FAIL"} | ${r.detail.replace(/\|/g, "/")} |`).join("\n")}\n`);
if(infra.length) fs.appendFileSync('e2e/git-result.md',`\n#### infra — transient setup/read failures\n${infra.map(line=>`- ${line}`).join('\n')}\n`);
process.exit(failed ? 1 : 0);
