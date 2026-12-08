#!/usr/bin/env node
// custom GitHub MCP - live test of gh_run (GitHub CLI layer, runner 0.12.0), as an MCP client through this deployment's
// Worker. Writes ONLY to the throwaway repository E2E_REPO (default mcp-tool-sandbox): a release + tag, an Actions
// secret and an Actions variable named e2e-gh-<run> / E2E_GH_<run>, all deleted at the end.
// Checks: release created with an uploaded asset, secret set via stdin (value never echoed), listed, deleted; variable
// set / get / delete; refusals: gh api, --repo, gh auth, secret value in args, absolute path. No secrets are printed.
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
const TAG = `e2e-gh-${RUN}`, SECRET = `E2E_GH_${RUN}`, VAR = `E2E_GH_VAR_${RUN}`;
const VALUE = `v-${Math.random().toString(36).slice(2)}-${RUN}`;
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
const results = [];
const check = (name, pass, detail = "") => { results.push({ name, ok: !!pass, detail: String(detail) }); console.log(`${pass ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`); };
const gh = async (args, extra = {}) => {
  const r = await tool("gh_run", { owner: O, repo: R, args, ...extra });
  return { r, j: json(r), text: textOf(r) };
};
const brief = (x) => ((x.j && `exit ${x.j.exit_code}: ${x.j.stderr || x.j.stdout}`) || x.text).replace(VALUE, "***").slice(0, 160);

try {
  await tool("wake_runner", {});
  const list = await rpc("tools/list", {});
  // Prefix listing (#102) lists only a few tools: complete the catalogue (with schemas) through github_tools.
  { const shown = list.result?.tools || []; let all = []; try { all = JSON.parse((await rpc("tools/call", { name: "github_tools", arguments: { limit: 200 } })).result.content[0].text).tools || []; } catch {} const miss = all.map((t) => t.name).filter((n) => !shown.some((s) => s.name === n)); for (let i = 0; i < miss.length; i += 20) { try { shown.push(...(JSON.parse((await rpc("tools/call", { name: "github_tools", arguments: { names: miss.slice(i, i + 20) } })).result.content[0].text).tools || [])); } catch {} } if (list.result) list.result.tools = shown; }
  const names = (list.result?.tools || []).map((t) => t.name);
  check("gh_run listed", names.includes("gh_run"), `${names.length} tools`);
  const info = json(await tool("server_info", {}));
  check("runner 0.12.0+ with gh_cli stats", info && info.gh_cli && /^0\.(1[2-9]|[2-9]\d)\./.test(info.runner_version), info && info.runner_version);

  // release + asset
  const asset = `hello from e2e-gh ${RUN}\n`;
  const cr = await gh(["release", "create", TAG, "dist/e2e-asset.txt", "--target", "main", "--title", `e2e ${RUN}`, "--notes", "temporary, deleted by the test"],
    { files: [{ name: "dist/e2e-asset.txt", text: asset }] });
  check("release created with an asset", cr.j && cr.j.exit_code === 0, brief(cr));
  const vw = await gh(["release", "view", TAG, "--json", "assets,tagName", "--jq", "[.tagName, (.assets[] | .name + \":\" + (.size|tostring))] | join(\" \")"]);
  check("asset uploaded with the right size", vw.j && vw.j.exit_code === 0 && vw.j.stdout.includes(`e2e-asset.txt:${Buffer.byteLength(asset)}`), brief(vw));

  // secret
  const ss = await gh(["secret", "set", SECRET], { stdin_text: VALUE });
  check("secret set from stdin", ss.j && ss.j.exit_code === 0, brief(ss));
  check("secret value never echoed", !ss.text.includes(VALUE));
  const sl = await gh(["secret", "list", "--json", "name", "--jq", ".[].name"]);
  check("secret listed", sl.j && sl.j.exit_code === 0 && sl.j.stdout.split("\n").includes(SECRET), brief(sl));
  const sd = await gh(["secret", "delete", SECRET]);
  const sl2 = await gh(["secret", "list", "--json", "name", "--jq", ".[].name"]);
  check("secret deleted", sd.j && sd.j.exit_code === 0 && sl2.j && !sl2.j.stdout.split("\n").includes(SECRET), brief(sd));

  // variable
  const vs = await gh(["variable", "set", VAR, "--body", "e2e-value"]);
  const vg = await gh(["variable", "get", VAR]);
  check("variable set + get", vs.j && vs.j.exit_code === 0 && vg.j && vg.j.stdout.trim() === "e2e-value", brief(vg));
  const vd = await gh(["variable", "delete", VAR]);
  check("variable deleted", vd.j && vd.j.exit_code === 0, brief(vd));

  // refusals (nothing runs)
  const refusals = [
    [["api", "/user"], /not allowed/],
    [["release", "list", "--repo", `${O}/not-this-repo`], /--repo/],
    [["auth", "token"], /not allowed/],
    [["secret", "set", "X", "--body", "v"], /stdin_text, never in args/],
    [["release", "upload", TAG, "/etc/passwd"], /absolute/],
  ];
  for (const [args, re] of refusals) {
    const x = await gh(args, { stdin_text: "v" });
    check(`refused: gh ${args.slice(0, 3).join(" ")}`, x.r.result?.isError && re.test(x.text), x.text.slice(0, 100));
  }
} catch (e) {
  check("run", false, String(e.message || e).slice(0, 300));
} finally {
  try {
    await gh(["release", "delete", TAG, "--yes", "--cleanup-tag"]);
    const gone = await gh(["release", "view", TAG]);
    const tag = await tool("github_api", { method: "GET", path: `/repos/${O}/${R}/git/matching-refs/tags/${TAG}` });
    const left = json(tag);
    check("cleanup: release and tag deleted", gone.j && gone.j.exit_code !== 0 && left && Array.isArray(left.data) && left.data.length === 0, brief(gone));
  } catch (e) { check("cleanup", false, String(e.message || e).slice(0, 200)); }
  try { await gh(["secret", "delete", SECRET]); } catch {}
  try { await gh(["variable", "delete", VAR]); } catch {}
}

const failed = results.filter((r) => !r.ok).length;
fs.mkdirSync("e2e", { recursive: true });
fs.writeFileSync("e2e/gh-result.md", `### gh_run test: ${results.length - failed} PASS, ${failed} FAIL\n\n| check | result | detail |\n|---|---|---|\n${results.map((r) => `| ${r.name} | ${r.ok ? "PASS" : "FAIL"} | ${r.detail.replace(/\|/g, "/").replace(/\n/g, " ")} |`).join("\n")}\n`);
process.exit(failed ? 1 : 0);
