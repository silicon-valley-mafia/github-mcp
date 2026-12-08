#!/usr/bin/env node
// custom GitHub MCP - local-mode end-to-end check (TODO #149): starts runner/local.mjs the way an MCP client does
// (stdio) and the way a self-hosted server does (HTTP on 127.0.0.1), talks MCP to it and checks real replies. Used by
// the platform matrix (every GitHub-hosted OS + RHEL-family containers) and by runner/test/e2e-local.test.mjs.
//
//   node scripts/e2e-local.mjs [--modes stdio,http] [--report file.json]
//
// Without a real token (MCP_GH_PAT unset or "not-a-real-token") only the OFFLINE checks run: start-up, handshake,
// tool list, server_info, owner guard, bad input, clean shutdown, HTTP auth/origin/health. With MCP_GH_PAT and
// E2E_READ_REPO=owner/repo it also READS that repository live (never writes): file read checked byte-for-byte against
// the local checkout (E2E_READ_REF, default GITHUB_SHA or the default branch), list_files, grep_repo, a 404 path.
// Exit 1 if any check FAILs. Prints one line per check + a JSON summary; no token, no file content is printed.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const MODES = opt("--modes", "stdio,http").split(",").map((s) => s.trim()).filter(Boolean);
const REPORT = opt("--report", "");
const FAKE = "not-a-real-token";
const TOKEN = String(process.env.MCP_GH_PAT || "").trim();
const READ_REPO = String(process.env.E2E_READ_REPO || "").trim();
const LIVE = !!TOKEN && TOKEN !== FAKE && /^[\w.-]+\/[\w.-]+$/.test(READ_REPO);
const [RO, RR] = LIVE ? READ_REPO.split("/") : ["probe", "none"];
const REF = process.env.E2E_READ_REF || process.env.GITHUB_SHA || "";
const TIMEOUT = Number(process.env.E2E_TIMEOUT_MS || 60000);

const results = [];
const rec = (mode, name, status, detail = "") => {
  results.push({ mode, name, status, detail: String(detail).slice(0, 300) });
  console.log(`${status.padEnd(4)} [${mode}] ${name}${detail ? ` - ${String(detail).slice(0, 200)}` : ""}`);
};
const check = async (mode, name, fn) => {
  try { const d = await fn(); rec(mode, name, "PASS", typeof d === "string" ? d : ""); }
  catch (e) { rec(mode, name, e && e.skip ? "SKIP" : "FAIL", (e && e.message) || e); }
};
const skip = (why) => Object.assign(new Error(why), { skip: true });
const must = (c, m) => { if (!c) throw new Error(m); };
const gitBlobSha = (b) => crypto.createHash("sha1").update(Buffer.concat([Buffer.from(`blob ${b.length}\0`), b])).digest("hex");
const text = (r) => { must(r && r.result && Array.isArray(r.result.content), `no result: ${JSON.stringify(r && r.error || r).slice(0, 200)}`); return r.result.content.map((c) => c.text || "").join(""); };
const json = (r) => { const t = text(r); try { return JSON.parse(t.slice(t.indexOf("{"))); } catch { throw new Error(`not JSON: ${t.slice(0, 120)}`); } };

function childEnv(extra) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-local-"));
  return { ...process.env, MCP_GH_PAT: LIVE ? TOKEN : FAKE, REMOTE_MCP_URL: "off", ALLOWED_OWNERS: RO, AUDIT_SINK: "off",
    MCP_SCRATCH_DIR: path.join(scratch, "scratch"), UPLOAD_DIR: path.join(scratch, "uploads"), MCP_DATA_DIR: path.join(scratch, "data"), ...extra };
}
function start(extra) {
  const p = spawn(process.execPath, [path.join(ROOT, "runner", "local.mjs")], { cwd: ROOT, env: childEnv(extra), stdio: ["pipe", "pipe", "pipe"] });
  p.errText = ""; p.stderr.on("data", (d) => { p.errText += d; });
  p.exited = new Promise((r) => p.on("exit", (code, sig) => r({ code, sig })));
  return p;
}
const withTimeout = (pr, ms, what) => Promise.race([pr, new Promise((_, j) => setTimeout(() => j(new Error(`timeout: ${what}`)), ms))]);

// Calls shared by both transports. call(method, params) -> JSON-RPC reply.
async function common(mode, call) {
  await check(mode, "initialize", async () => {
    const r = await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e-local", version: "1" } });
    must(r.result && r.result.serverInfo, "no serverInfo"); return `${r.result.serverInfo.name} ${r.result.serverInfo.version}`;
  });
  await check(mode, "tools/list", async () => {
    const r = await call("tools/list", {}); const n = (r.result && r.result.tools || []).length;
    must(n >= 20, `only ${n} tools`); must(r.result.tools.every((t) => t.name && t.inputSchema), "tool without name/schema"); return `${n} tools`;
  });
  await check(mode, "server_info (mode=local, platform)", async () => {
    const i = json(await call("tools/call", { name: "server_info", arguments: {} }));
    must(i.mode === "local", `mode ${i.mode}`); return `${i.runner_version} ${process.platform}/${process.arch}`;
  });
  await check(mode, "owner guard refuses another owner", async () => {
    const r = await call("tools/call", { name: "read_file_any_size", arguments: { owner: "someone-else-e2e", repo: "x", path: "README.md" } });
    const t = text(r); must(r.result.isError === true && /not allowed/i.test(t), `not refused: ${t.slice(0, 120)}`);
  });
  await check(mode, "unknown tool -> clean error", async () => {
    const r = await call("tools/call", { name: "no_such_tool_e2e", arguments: {} });
    must(r.error || (r.result && r.result.isError), "no error");
  });
  await check(mode, "Unicode round trip (params echo in error)", async () => {
    const r = await call("tools/call", { name: "read_file_any_size", arguments: { owner: "someone-else-e2e", repo: "ü-ñ-日本", path: "dir with spaces/ü.md" } });
    must(r.result && r.result.isError, "expected an error reply"); // reply parsed as UTF-8 JSON = transport is clean
  });
  if (!LIVE) { rec(mode, "live reads", "SKIP", "no MCP_GH_PAT / E2E_READ_REPO (offline run)"); return; }
  await check(mode, "live: read_file_any_size = local checkout bytes", async () => {
    const local = fs.readFileSync(path.join(ROOT, "README.md"));
    const i = json(await call("tools/call", { name: "read_file_any_size", arguments: { owner: RO, repo: RR, path: "README.md", ...(REF ? { ref: REF } : {}), as: "none" } }));
    must(i.size === local.length, `size ${i.size} != ${local.length}`);
    must(i.git_blob_sha === gitBlobSha(local), `blob ${i.git_blob_sha} != local ${gitBlobSha(local)} (checkout with CRLF?)`);
    return `${i.size} B`;
  });
  await check(mode, "live: list_files", async () => {
    const i = json(await call("tools/call", { name: "list_files", arguments: { owner: RO, repo: RR, path: "runner", recursive: false, limit: 5, ...(REF ? { ref: REF } : {}) } }));
    const items = i.items || i.files || i.entries || []; must(items.length > 0, "empty listing"); return `${items.length} entries`;
  });
  await check(mode, "live: grep_repo", async () => {
    const i = json(await call("tools/call", { name: "grep_repo", arguments: { owner: RO, repo: RR, pattern: "custom GitHub MCP", path_prefix: "runner", max_matches: 3, ...(REF ? { ref: REF } : {}) } }));
    must((i.match_count || 0) > 0, "no match"); return `${i.match_count} matches`;
  });
  await check(mode, "live: missing file -> clear 404", async () => {
    const r = await call("tools/call", { name: "read_file_any_size", arguments: { owner: RO, repo: RR, path: "no/such/file-e2e.txt" } });
    const t = text(r); must(r.result.isError && /404|not found/i.test(t), `got: ${t.slice(0, 120)}`);
  });
}

async function stdio() {
  const p = start({});
  let buf = "", id = 0; const waiting = new Map();
  p.stdout.setEncoding("utf8");
  p.stdout.on("data", (d) => {
    buf += d; let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue;
      let m; try { m = JSON.parse(line); } catch { rec("stdio", "stdout carries only JSON", "FAIL", line.slice(0, 100)); continue; }
      const w = waiting.get(m.id); if (w) { waiting.delete(m.id); w(m); }
    }
  });
  const call = (method, params) => { const my = ++id; p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: my, method, params }) + "\n");
    return withTimeout(new Promise((r) => waiting.set(my, r)), TIMEOUT, method); };
  await common("stdio", call);
  await check("stdio", "parse error -> JSON-RPC -32700", async () => {
    const pr = new Promise((r) => waiting.set(null, r)); p.stdin.write("{not json\n");
    const r = await withTimeout(pr, TIMEOUT, "parse error"); must(r.error && r.error.code === -32700, JSON.stringify(r).slice(0, 100));
  });
  await check("stdio", "stdin closed -> exits 0", async () => {
    p.stdin.end(); const e = await withTimeout(p.exited, 20000, "exit"); must(e.code === 0, `exit ${e.code} ${e.sig || ""}`);
  });
  if (p.exitCode === null) p.kill();
}

async function http() {
  const KEY = crypto.randomBytes(16).toString("hex");
  const p = start({ MCP_HTTP_PORT: "0", MCP_KEY: KEY });
  let url = "";
  await check("http", "starts on 127.0.0.1", async () => {
    url = await withTimeout(new Promise((res, rej) => {
      const look = () => { const m = /ready on (http:\/\/127\.0\.0\.1:\d+)\/mcp/.exec(p.errText); if (m) res(m[1]); };
      p.stderr.on("data", look); look(); p.exited.then((e) => rej(new Error(`exited ${e.code}: ${p.errText.slice(-200)}`)));
    }), TIMEOUT, "listen");
    return url;
  });
  if (!url) { p.kill(); return; }
  let id = 0;
  const post = (body, headers = {}) => fetch(`${url}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${KEY}`, ...headers }, body, signal: AbortSignal.timeout(TIMEOUT) });
  const call = async (method, params) => (await post(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }))).json();
  await check("http", "GET /health", async () => { const r = await fetch(`${url}/health`); const j = await r.json(); must(r.status === 200 && j.mode === "local-http", `${r.status}`); });
  await check("http", "no key -> 401", async () => { const r = await post("{}", { authorization: "" }); must(r.status === 401, `${r.status}`); });
  await check("http", "wrong key -> 401", async () => { const r = await post("{}", { authorization: "Bearer wrong-key-0123456789abcdef" }); must(r.status === 401, `${r.status}`); });
  await check("http", "browser Origin -> 403", async () => { const r = await post("{}", { origin: "https://evil.example" }); must(r.status === 403, `${r.status}`); });
  await common("http", call);
  await check("http", "SIGTERM -> stops", async () => {
    p.kill("SIGTERM"); const e = await withTimeout(p.exited, 20000, "exit");
    // Windows has no signals: kill() ends the process at once (code null / 1). Elsewhere a clean 0 is required.
    must(process.platform === "win32" || e.code === 0, `exit ${e.code} ${e.sig || ""}`);
  });
}

console.log(`e2e-local: ${process.platform}/${process.arch} node ${process.version}; modes ${MODES.join(",")}; ${LIVE ? `live reads on ${READ_REPO}` : "offline"}`);
if (MODES.includes("stdio")) await stdio();
if (MODES.includes("http")) await http();
const count = (s) => results.filter((r) => r.status === s).length;
const summary = { platform: process.platform, arch: process.arch, node: process.version, os: `${os.type()} ${os.release()}`, live: LIVE,
  pass: count("PASS"), fail: count("FAIL"), skip: count("SKIP"), results };
if (REPORT) fs.writeFileSync(REPORT, JSON.stringify(summary, null, 1));
console.log(JSON.stringify({ pass: summary.pass, fail: summary.fail, skip: summary.skip }));
process.exit(summary.fail ? 1 : 0);
