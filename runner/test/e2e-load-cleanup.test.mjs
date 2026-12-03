// e2e-load.mjs cleanup (2026-12-03): run 46874307620 left a 90 MB branch load/74307620 in mcp-tool-sandbox because the
// final delete_branch got one HTTP 429 and was not retried. The script now retries the delete on 429 / busy and, before
// each run, removes load/<digits> branches left by earlier runs. These tests run the real script in a child process
// against a fake MCP Worker (fetch replaced by a preloaded module); nothing touches the network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT = fileURLToPath(new URL("../e2e-load.mjs", import.meta.url));

// Fake Worker: answers tools/call by tool name; state + call log live in JSON files given by env.
const MOCK = `
import fs from "node:fs";
const st = JSON.parse(fs.readFileSync(process.env.MOCK_STATE, "utf8"));
const log = (x) => fs.appendFileSync(process.env.MOCK_LOG, JSON.stringify(x) + "\\n");
let deletes = 0;
const ok = (obj) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(obj) }] } }), { status: 200 });
const toolErr = (msg) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: msg }] } }), { status: 200 });
globalThis.fetch = async (url, init) => {
  const body = JSON.parse(init.body);
  const { name, arguments: a } = body.params;
  log({ name, a });
  if (name === "wake_runner") return ok({});
  if (name === "server_info") return ok({ runner_version: "t", run_id: 1, uploads: { open: 0, refused: 0, bytes: 0 }, memory: { peak_pct: 1, refused: 0, restarts: 0 } });
  if (name === "github_api") {
    if (/matching-refs/.test(a.path)) return st.listFails ? new Response("", { status: 502 }) : ok({ status: 200, data: st.refs || [] });
    if (/git\\/ref\\/heads\\/main/.test(a.path)) return ok({ status: 200, data: { object: { sha: "m" } } });
    return ok({ status: 201, data: {} });
  }
  if (name === "delete_branch") {
    deletes++;
    if (a.branch === st.notFound) return toolErr("NOT_FOUND branch does not exist");
    if (deletes <= (st.fail429 || 0)) return new Response("", { status: 429 });
    return ok({ deleted: true, branch: a.branch });
  }
  return toolErr("UNEXPECTED_TOOL " + name);
};
`;

function run(state) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "e2eload-"));
  const mock = path.join(dir, "mock.mjs");
  fs.writeFileSync(mock, MOCK);
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(state));
  const logf = path.join(dir, "calls.log");
  fs.writeFileSync(logf, "");
  // --import needs a file:// URL on Windows (a bare "C:\..." path is read as URL scheme "c:").
  const r = spawnSync(process.execPath, ["--import", pathToFileURL(mock).href, SCRIPT], {
    cwd: dir, encoding: "utf8", timeout: 30000,
    env: { PATH: process.env.PATH, WORKER_URL: "http://fake", MCP_KEY: "k", GITHUB_REPOSITORY_OWNER: "o", GITHUB_REPOSITORY: "o/github-mcp",
      GITHUB_RUN_ID: "46999999123", LOAD_BIG_MB: "0", LOAD_PARALLEL: "0", LOAD_CLEAN_WAIT_MS: "0",
      MOCK_STATE: path.join(dir, "state.json"), MOCK_LOG: logf },
  });
  const calls = fs.readFileSync(logf, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const summary = fs.existsSync(path.join(dir, "e2e/load-result.md")) ? fs.readFileSync(path.join(dir, "e2e/load-result.md"), "utf8") : "";
  fs.rmSync(dir, { recursive: true, force: true });
  return { code: r.status, out: r.stdout + r.stderr, calls, summary };
}
const deletes = (calls) => calls.filter((c) => c.name === "delete_branch").map((c) => c.a);

test("final cleanup is retried after HTTP 429 and the run still passes", () => {
  const r = run({ refs: [], fail429: 2 });
  const d = deletes(r.calls);
  assert.equal(d.length, 3, r.out);
  assert.ok(d.every((x) => x.branch === "load/99999123"));
  assert.match(r.out, /cleanup: load\/99999123 deleted/);
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.summary, /WARN/);
});

test("cleanup gives up after 4 tries with a WARN row, without failing the load result", () => {
  const r = run({ refs: [], fail429: 99 });
  assert.equal(deletes(r.calls).length, 4);
  assert.match(r.out, /cleanup: load\/99999123 NOT deleted - HTTP 429/);
  assert.match(r.summary, /\| WARN \| cleanup \| load\/99999123 was not deleted/);
  assert.equal(r.code, 0, r.out);
});

test("a non-retryable delete error is not retried", () => {
  const r = run({ refs: [], notFound: "load/99999123" });
  assert.equal(deletes(r.calls).length, 1);
  assert.match(r.out, /NOT deleted - NOT_FOUND/);
});

test("old load/<digits> branches are removed first (sha-pinned); own, non-numeric and other branches are left", () => {
  const r = run({ refs: [
    { ref: "refs/heads/load/74307620", object: { sha: "aaa" } },
    { ref: "refs/heads/load/99999123", object: { sha: "own" } },
    { ref: "refs/heads/load/keep-me", object: { sha: "k" } },
    { ref: "refs/heads/loading/1", object: { sha: "x" } },
  ] });
  const d = deletes(r.calls);
  assert.deepEqual(d[0], { owner: "o", repo: "mcp-tool-sandbox", branch: "load/74307620", expected_sha: "aaa" });
  assert.deepEqual(d.map((x) => x.branch), ["load/74307620", "load/99999123"]);
  // the sweep happens before this run's branch is created
  const iSweep = r.calls.findIndex((c) => c.name === "delete_branch");
  const iCreate = r.calls.findIndex((c) => c.name === "github_api" && c.a.method === "POST");
  assert.ok(iSweep >= 0 && iSweep < iCreate);
  assert.equal(r.code, 0, r.out);
});

test("listing old branches failing does not fail the run", () => {
  const r = run({ listFails: true });
  assert.match(r.out, /could not list old load\/ branches/);
  assert.equal(deletes(r.calls).length, 1);
  assert.equal(r.code, 0, r.out);
});
