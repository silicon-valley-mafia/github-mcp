// Audit 2026-12-09: repo: "owner/name" failed every tool with a bare "bad repo". The Worker now splits it before the
// permission check, the audit line and forwarding.
import test from "node:test";
import assert from "node:assert/strict";
import { fixRepoArgs, fixApiPath, parseAliases, fixOwnerAliases } from "../src/repo-args.js";

const AENV = { OWNER_ALIASES: "old-name=new-name, Bad=, x=x  Other=acme" };
test("parseAliases keeps valid old=new pairs only", () => {
  assert.deepEqual([...parseAliases(AENV.OWNER_ALIASES)], [["old-name", "new-name"], ["other", "acme"]]);
  assert.equal(parseAliases("").size, 0);
});
test("fixOwnerAliases maps a renamed owner everywhere, else null", () => {
  assert.deepEqual(fixOwnerAliases("list_files", { owner: "Old-Name", repo: "R" }, AENV), { owner: "new-name", repo: "R" });
  assert.deepEqual(fixOwnerAliases("x", { repo: "old-name/R" }, AENV), { repo: "new-name/R" });
  assert.deepEqual(fixOwnerAliases("copy_path", { owner: "me", source_owner: "other", source_repo: "a" }, AENV), { owner: "me", source_owner: "acme", source_repo: "a" });
  assert.deepEqual(fixOwnerAliases("github_api", { path: "/repos/old-name/R/contents/a?ref=b" }, AENV), { path: "/repos/new-name/R/contents/a?ref=b" });
  assert.deepEqual(fixOwnerAliases("github_api", { graphql: "q", variables: { owner: "old-name", name: "R" } }, AENV), { graphql: "q", variables: { owner: "new-name", name: "R" } });
  assert.equal(fixOwnerAliases("list_files", { owner: "new-name", repo: "R" }, AENV), null);
  assert.equal(fixOwnerAliases("github_api", { path: "/user/repos" }, AENV), null);
  assert.equal(fixOwnerAliases("list_files", { owner: "old-name" }, {}), null, "no variable = no change");
  assert.equal(fixOwnerAliases("x", null, AENV), null);
});
import { keyId } from "../src/profiles.js";
import worker, { _resetMemory, _resetSettings } from "../src/index.js";

test("fixRepoArgs: splits only unambiguous owner/name forms", () => {
  assert.deepEqual(fixRepoArgs({ owner: "me", repo: "me/r", path: "a" }), { owner: "me", repo: "r", path: "a" });
  assert.deepEqual(fixRepoArgs({ owner: "Me", repo: "me/r" }), { owner: "Me", repo: "r" }, "owner case is not a conflict");
  assert.deepEqual(fixRepoArgs({ repo: "me/r" }), { owner: "me", repo: "r" }, "missing owner is filled");
  assert.deepEqual(fixRepoArgs({ owner: "me", repo: "https://github.com/me/r.git" }), { owner: "me", repo: "r" });
  assert.deepEqual(fixRepoArgs({ owner: "me", repo: "r", source_owner: "me", source_repo: "me/s" }), { owner: "me", repo: "r", source_owner: "me", source_repo: "s" });
  assert.deepEqual(fixRepoArgs({ owner: "me", repo: "r", sub_repo: "you/s" }), { owner: "me", repo: "r", sub_owner: "you", sub_repo: "s" });
  assert.equal(fixRepoArgs({ owner: "me", repo: "r" }), null, "nothing to fix");
  assert.equal(fixRepoArgs({ owner: "you", repo: "me/r" }), null, "two different owners: never guessed");
  assert.equal(fixRepoArgs({ owner: "me", repo: "me/r/x" }), null, "not owner/name");
  assert.equal(fixRepoArgs({ owner: "me", repo: "me/.." }), null);
  assert.equal(fixRepoArgs({ owner: 5, repo: "me/r" }), null);
  assert.equal(fixRepoArgs(null), null);
  assert.equal(fixRepoArgs([]), null);
  const a = { owner: "me", repo: "me/r" };
  fixRepoArgs(a);
  assert.equal(a.repo, "me/r", "the input is not changed");
});

const MCP_KEY = "client-key-xxxxxxxxxxxxxxxx";
const TUNNEL = "https://ra-test-tunnel.trycloudflare.com";
function kv() {
  const m = new Map();
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
let forwarded = [];
globalThis.fetch = async (url, init = {}) => {
  if (String(url) === `${TUNNEL}/mcp`) {
    forwarded.push({ headers: init.headers, body: JSON.parse(init.body) });
    const m = JSON.parse(init.body);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "ran" }], isError: false } }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return new Response(null, { status: 204 });
};
async function setup(profile) {
  _resetMemory(); _resetSettings();
  const env = { MCP_KEY, RUNNER_KEY: "runner-key-zzzzzzzzzzzzzzzz", MCP_GH_PAT: "pat", GH_REPO: "o/github-mcp", STATE: kv(), WAKE_WAIT_MS: "0", WAKE_POLL_MS: "1", AUDIT: "on" };
  env.STATE.m.set("runner", JSON.stringify({ url: TUNNEL, run_id: "7", at: Date.now(), caps: ["unwrap"] }));
  env.STATE.m.set("profiles", JSON.stringify({ version: 1, seeded: "x", connections: { [await keyId(MCP_KEY)]: profile } }));
  return env;
}
const call = (env, params) => worker.fetch(new Request("https://w.example.workers.dev/mcp", {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${MCP_KEY}`, "mcp-protocol-version": "2025-06-18" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params }),
}), env, { waitUntil() {} });
const audit = (h) => JSON.parse(Buffer.from(h["x-audit"], "base64url").toString("utf8"));

test("worker: a direct call and a github-wrapped call both reach the runner as owner + name; audit shows the real repo", async () => {
  const env = await setup({ tier: "full" });
  forwarded = [];
  const r1 = await call(env, { name: "list_files", arguments: { owner: "o", repo: "o/r", path: "x" } });
  assert.equal(r1.status, 200);
  assert.deepEqual(forwarded[0].body.params, { name: "list_files", arguments: { owner: "o", repo: "r", path: "x" } });
  assert.equal(audit(forwarded[0].headers).at(-1).repo, "o/r");
  forwarded = [];
  await call(env, { name: "github", arguments: { tool: "list_commits", arguments: { owner: "o", repo: "o/r" } } });
  assert.deepEqual(forwarded[0].body.params, { name: "list_commits", arguments: { owner: "o", repo: "r" } }, "re-encoded inner call");
  assert.equal(forwarded[0].headers["x-mcp-unwrap"], undefined, "no runner-side unwrap of the original bytes");
  forwarded = [];
  await call(env, { name: "list_files", arguments: { owner: "o", repo: "r" } });
  assert.deepEqual(forwarded[0].body.params.arguments, { owner: "o", repo: "r" }, "a normal call is untouched");
});

test("worker: per-repo permissions are checked against the split repo", async () => {
  const env = await setup({ tier: "read-only", repos: ["o/r"] });
  forwarded = [];
  const r = await (await call(env, { name: "list_files", arguments: { owner: "o", repo: "o/r" } })).json();
  assert.equal(r.result.isError, false, JSON.stringify(r));
  assert.equal(forwarded.length, 1);
});

// Bug hunt 2026-12-09: github_api path "repos/o/r" (no leading "/") or a full https://api.github.com/... link (GitHub's
// replies hand those out) was refused; the refusal also said "Nothing was read or changed." twice.
test("fixApiPath: leading slash and api.github.com links only; everything else untouched", () => {
  assert.deepEqual(fixApiPath("github_api", { path: "repos/o/r/releases" }), { path: "/repos/o/r/releases" });
  assert.deepEqual(fixApiPath("github_api", { method: "GET", path: "https://api.github.com/repos/o/r/actions/jobs/5/logs" }),
    { method: "GET", path: "/repos/o/r/actions/jobs/5/logs" });
  assert.deepEqual(fixApiPath("github_api", { path: "search/issues?q=x" }), { path: "/search/issues?q=x" });
  assert.equal(fixApiPath("github_api", { path: "/repos/o/r" }), null, "already fine");
  assert.equal(fixApiPath("github_api", { path: "https://evil.example.com/repos/o/r" }), null, "other hosts are not rewritten");
  assert.equal(fixApiPath("github_api", { path: "https://api.github.com.evil.com/repos" }), null);
  assert.equal(fixApiPath("github_api", { path: "relative/thing" }), null, "unknown first segment: left for the normal refusal");
  assert.equal(fixApiPath("github_api", { path: "repos/../user" }), null, "no .. segments");
  assert.equal(fixApiPath("list_files", { path: "repos/x" }), null, "only github_api");
  assert.equal(fixApiPath("github_api", { path: 5 }), null);
});

test("worker: github_api relative path / API link reach the runner fixed; a refusal says 'Nothing was read or changed.' once", async () => {
  const env = await setup({ tier: "full" });
  forwarded = [];
  await call(env, { name: "github_api", arguments: { path: "repos/o/r/releases" } });
  assert.equal(forwarded.at(-1).body.params.arguments.path, "/repos/o/r/releases");
  forwarded = [];
  await call(env, { name: "github", arguments: { api: { path: "https://api.github.com/repos/o/r/actions/runs" } } });
  assert.equal(forwarded.at(-1).body.params.arguments.path, "/repos/o/r/actions/runs", "also through the github bridge tool");
  forwarded = [];
  const r = await (await call(env, { name: "github_api", arguments: { path: "relative/thing" } })).json();
  const text = r.result.content[0].text;
  assert.match(text, /path must start with \//);
  assert.equal(text.split("Nothing was read or changed.").length - 1, 1, text);
  assert.equal(forwarded.length, 0);
});
