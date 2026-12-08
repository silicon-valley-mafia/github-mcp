#!/usr/bin/env node
// custom GitHub MCP - live write-safety test (idempotency keys), acting as an MCP client through this deployment's
// Worker. Writes ONLY to one temporary file in the throwaway repository E2E_REPO (default mcp-tool-sandbox) and
// deletes it at the end. Prints PASS/FAIL per check; no secrets, no file contents. Exit 1 if any check fails.
// Needs: WORKER_URL, MCP_KEY, GITHUB_REPOSITORY_OWNER (or E2E_OWNER).
import fs from "node:fs";

const W = String(process.env.WORKER_URL || "").replace(/\/+$/, "");
const KEY = String(process.env.MCP_KEY || "").split(/[\s,]+/).filter(Boolean)[0];
const O = process.env.E2E_OWNER || process.env.GITHUB_REPOSITORY_OWNER;
const R = process.env.E2E_REPO || "mcp-tool-sandbox";
// Throwaway repositories only: the tests merge into main, rewrite the description and delete labels.
if (!/sandbox/i.test(R) || R === String(process.env.GITHUB_REPOSITORY || "").split("/")[1]) {
  console.error("E2E_REPO must be a throwaway repository whose name contains \"sandbox\""); process.exit(2);
}
const RUN = String(process.env.GITHUB_RUN_ID || Date.now()).slice(-8);
const FILE = `t/idem-${RUN}.md`;
if (!W || !KEY || !O) { console.error("WORKER_URL, MCP_KEY and GITHUB_REPOSITORY_OWNER (or E2E_OWNER) are required"); process.exit(2); }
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
const textOf = (r) => (r.result?.content || []).map((c) => c.text || "").join("\n");
// tools/call that waits out RUNNER_STARTING (up to ~4 min).
async function tool(name, args) {
  for (let i = 0; i < 16; i++) {
    const r = await rpc("tools/call", { name, arguments: args });
    if (r.result?.isError && /^RUNNER_STARTING/.test(textOf(r))) { await rpc("tools/call", { name: "wake_runner", arguments: {} }); await sleep(15000); continue; }
    return r;
  }
  throw new Error("runner did not come up");
}
const size = async () => {
  const r = await tool("read_file_any_size", { owner: O, repo: R, path: FILE, as: "none" });
  if (r.result?.isError) return /404|Not Found/i.test(textOf(r)) ? 0 : NaN;
  return JSON.parse(textOf(r)).size;
};

const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`); };
const append = (key, text) => tool("append_text", { owner: O, repo: R, branch: "main", path: FILE, message: `e2e-safety ${RUN}`, text, idempotency_key: key });

try {
  await tool("wake_runner", {});
  const list = await rpc("tools/list", {});
  // Prefix listing (#102) lists only a few tools: complete the catalogue (with schemas) through github_tools.
  { const shown = list.result?.tools || []; let all = []; try { all = JSON.parse((await rpc("tools/call", { name: "github_tools", arguments: { limit: 200 } })).result.content[0].text).tools || []; } catch {} const miss = all.map((t) => t.name).filter((n) => !shown.some((s) => s.name === n)); for (let i = 0; i < miss.length; i += 20) { try { shown.push(...(JSON.parse((await rpc("tools/call", { name: "github_tools", arguments: { names: miss.slice(i, i + 20) } })).result.content[0].text).tools || [])); } catch {} } if (list.result) list.result.tools = shown; }
  const tools = list.result?.tools || [];
  const ap = tools.find((t) => t.name === "append_text");
  const rd = tools.find((t) => t.name === "get_file_contents");
  check("schema: write tools offer idempotency_key", !!ap?.inputSchema?.properties?.idempotency_key, ap ? "" : "append_text not listed (Worker tool cache may predate runner 0.8.0)");
  check("schema: read tools do not", !!rd && !rd.inputSchema?.properties?.idempotency_key);

  const k1 = `e2e-${RUN}-a`;
  const r1 = await append(k1, "line A\n");
  const s1 = await size();
  check("first call with a key writes", !r1.result?.isError && s1 > 0, `size ${s1}`);
  const r2 = await append(k1, "line A\n");
  const s2 = await size();
  check("repeat with same key + args is replayed, not written", r2.result?._meta?.idempotent_replay === true && s2 === s1, `replay=${r2.result?._meta?.idempotent_replay} size ${s1}->${s2}`);
  const r3 = await append(k1, "DIFFERENT\n");
  check("same key + different args is refused", r3.result?.isError && /^IDEMPOTENCY_CONFLICT/.test(textOf(r3)), textOf(r3).slice(0, 60));
  const s3 = await size();
  check("refused call changed nothing", s3 === s1, `size ${s3}`);

  const k2 = `e2e-${RUN}-b`;
  const [p1, p2] = await Promise.all([append(k2, "line B\n"), append(k2, "line B\n")]);
  const s4 = await size();
  const replays = [p1, p2].filter((r) => r.result?._meta?.idempotent_replay === true).length;
  check("two simultaneous calls with one key write once", !p1.result?.isError && !p2.result?.isError && s4 === s1 + "line B\n".length && replays === 1, `size ${s1}->${s4}, replays ${replays}`);

  const r5 = await append(`e2e-${RUN}-bad key`, "x\n");
  check("invalid key refused", r5.result?.isError && /^IDEMPOTENCY_KEY_INVALID/.test(textOf(r5)));
} catch (e) {
  check("run", false, String(e.message || e).slice(0, 200));
} finally {
  try { await tool("commit_files", { owner: O, repo: R, branch: "main", message: `e2e-safety ${RUN}: clean up`, files: [{ path: FILE, delete: true }] }); } catch {}
}

const failed = results.filter((r) => !r.ok).length;
fs.mkdirSync("e2e", { recursive: true });
fs.writeFileSync("e2e/safety-result.md", `### Write-safety test: ${results.length - failed} PASS, ${failed} FAIL\n\n| check | result | detail |\n|---|---|---|\n${results.map((r) => `| ${r.name} | ${r.ok ? "PASS" : "FAIL"} | ${r.detail.replace(/\|/g, "/")} |`).join("\n")}\n`);
process.exit(failed ? 1 : 0);
