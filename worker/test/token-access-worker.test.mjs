// TODO #155 (owner request 2026-12-08): per-connection allow-list of GitHub tokens (main / reserve / extra names), and
// built-in presets on a risk ladder plus presets that mirror well-known GitHub connectors.
import test from "node:test";
import assert from "node:assert/strict";
import { keyId, normalizeProfile, parseTokenAccess, tokenAccessHeader, extraTokensHeader, tokenAccessProblem, checkCall } from "../src/profiles.js";
import { BUILTIN_PRESETS, PRESET_NOTES, PRESET_FIELDS, applyPreset, wideningChanges, riskyChanges, PICK_FIELDS } from "../src/admin-status.js";
import worker, { _resetMemory, _resetSettings } from "../src/index.js";

test("parseTokenAccess: default, lists with aliases, invalid", () => {
  for (const v of [undefined, null, "", "default", "ALL", "*", []]) assert.equal(parseTokenAccess(v), "default", String(v));
  assert.deepEqual(parseTokenAccess("mine, app, de-zone"), ["main", "reserve", "de-zone"]);
  assert.deepEqual(parseTokenAccess(["PAT", "pat", "friend"]), ["main", "friend"], "aliases + duplicates");
  for (const v of ["none", "-", "main, default", "bad name!", "x".repeat(40)]) assert.equal(parseTokenAccess(v), undefined, v);
  assert.equal(normalizeProfile({ token_access: "bad!" }).token_access, "default");
  assert.deepEqual(normalizeProfile({ token_access: "de-zone" }).token_access, ["de-zone"]);
});

test("headers: x-mcp-token-access + x-mcp-tokens follow the list; default unchanged", () => {
  const n = (p) => normalizeProfile(p);
  assert.equal(tokenAccessHeader(null), "*");
  assert.equal(tokenAccessHeader(n({})), "*");
  assert.equal(tokenAccessHeader(n({ token_access: "de-zone" })), "-");
  assert.equal(tokenAccessHeader(n({ token_access: "reserve, de-zone" })), "reserve");
  assert.equal(tokenAccessHeader(n({ token_access: "main,reserve" })), "main,reserve");
  assert.equal(extraTokensHeader(n({ tier: "full", token_access: "main, de-zone" })), "de-zone", "list names the extra tokens");
  assert.equal(extraTokensHeader(n({ tier: "full", token_access: "main", extra_tokens: "all" })), "-", "the list wins over extra_tokens");
  assert.equal(extraTokensHeader(n({ tier: "full" })), "*", "default: extra_tokens rules as before");
});

test("a pin the list forbids is reported", () => {
  assert.match(tokenAccessProblem({ token_access: "reserve", token_choice: "user" }), /pinned to "user"/);
  assert.match(tokenAccessProblem({ token_access: "main", token_choice: "reserve" }), /pinned to "reserve"/);
  assert.equal(tokenAccessProblem({ token_access: "main", token_choice: "user" }), null);
  assert.equal(tokenAccessProblem({ token_access: "default", token_choice: "reserve" }), null);
});

test("widening: removing the list or adding a token asks; narrowing does not", () => {
  const T = ["read-only", "read-write", "full"], b = { tier: "read-write", repos: ["me/a"], write_branches: ["x"] };
  const w = (x, y) => wideningChanges({ ...b, token_access: x }, { ...b, token_access: y }, T);
  assert.deepEqual(w(["de-zone"], "default"), ["GitHub tokens: de-zone -> all (default)"]);
  assert.deepEqual(w(["de-zone"], ["de-zone", "main"]), ["GitHub tokens added: main"]);
  assert.deepEqual(w("default", ["de-zone"]), []);
  assert.deepEqual(w(["main", "de-zone"], ["de-zone"]), []);
  assert.deepEqual(riskyChanges({ ...b, token_access: ["main"] }, { ...b, token_access: "default" }, T), []);
  assert.ok(PRESET_FIELDS.includes("token_access") && PICK_FIELDS.token_access);
  assert.deepEqual(applyPreset({ token_access: "default" }, { token_access: ["main"] }).token_access, ["main"]);
});

// ---- forwarding ----
const MCP_KEY = "client-key-tatatatatatatata";
const RUNNER_KEY = "runner-key-tatatatatatatata";
const TUNNEL = "https://ta-test-tunnel.trycloudflare.com";
function kv() { const m = new Map(); return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } }; }
let forwarded = [];
globalThis.fetch = async (url, init = {}) => {
  if (String(url) === `${TUNNEL}/mcp`) { forwarded.push({ headers: init.headers }); const m = JSON.parse(init.body);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "ran" }], isError: false } }), { status: 200, headers: { "content-type": "application/json" } }); }
  return new Response(null, { status: 204 });
};
test("Worker forwards the list as headers; a client's own copies are replaced", async () => {
  for (const [p, acc, ex] of [[{ tier: "full", token_access: ["de-zone"] }, "-", "de-zone"], [{ tier: "full", token_access: ["main", "reserve"] }, "main,reserve", "-"], [{ tier: "read-write" }, "*", "*"]]) {
    _resetMemory(); _resetSettings();
    const env = { MCP_KEY, RUNNER_KEY, MCP_GH_PAT: "pat", GH_REPO: "o/github-mcp", STATE: kv(), WAKE_WAIT_MS: "0", WAKE_POLL_MS: "1", AUDIT: "off" };
    env.STATE.m.set("runner", JSON.stringify({ url: TUNNEL, run_id: "7", at: Date.now(), caps: ["unwrap"] }));
    env.STATE.m.set("profiles", JSON.stringify({ version: 1, seeded: "x", connections: { [await keyId(MCP_KEY)]: p } }));
    forwarded = [];
    await worker.fetch(new Request("https://w.example.workers.dev/mcp", { method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${MCP_KEY}`, "mcp-protocol-version": "2025-06-18", "x-mcp-token-access": "*", "x-mcp-tokens": "*" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "get_file_contents", arguments: { owner: "o", repo: "x", path: "a" } } }) }), env, { waitUntil() {} });
    assert.equal(forwarded.length, 1);
    assert.equal(forwarded[0].headers["x-mcp-token-access"], acc, JSON.stringify(p));
    assert.equal(forwarded[0].headers["x-mcp-tokens"], ex, JSON.stringify(p));
    assert.equal(forwarded[0].headers['x-mcp-info-owner'],p.tier==='full'?'1':undefined);
  }
});

test('6i: profiles off admits secondary keys without granting owner diagnostics',async()=>{
  _resetMemory();_resetSettings();
  const second='secondary-key-0000000000';
  const env={MCP_KEY:`${MCP_KEY},${second}`,RUNNER_KEY,PROFILES:'off',STATE:kv(),AUDIT:'off'};
  env.STATE.m.set('runner',JSON.stringify({url:TUNNEL,run_id:'7',at:Date.now()}));
  for(const key of [MCP_KEY,second])for(const name of ['server_info','list_files']){
    forwarded=[];
    await worker.fetch(new Request('https://w.example.workers.dev/mcp',{method:'POST',
      headers:{authorization:`Bearer ${key}`,'content-type':'application/json','x-mcp-info-owner':'1'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:{}}})}),env,{waitUntil(){}});
    assert.equal(forwarded.length,1);
    assert.equal(forwarded[0].headers['x-mcp-info-owner'],key===MCP_KEY?'1':undefined);
  }
});

// ---- presets: what each one allows, through the real permission check ----
test('server_info: only the Worker selects rate scope and owner visibility',async()=>{
  for(const tier of ['read-only','read-write','full']){
    _resetMemory();_resetSettings();
    const env={MCP_KEY,RUNNER_KEY,GH_REPO:'o/github-mcp',STATE:kv(),AUDIT:'off'};
    env.STATE.m.set('runner',JSON.stringify({url:TUNNEL,run_id:'7',at:Date.now()}));
    env.STATE.m.set('profiles',JSON.stringify({version:1,seeded:'x',connections:{[await keyId(MCP_KEY)]:{
      tier,repos:['o/one'],token_access:['main'],token_choice:'user',deny_tools:['patch_text']
    }}}));
    forwarded=[];
    await worker.fetch(new Request('https://w.example.workers.dev/mcp',{method:'POST',
      headers:{authorization:`Bearer ${MCP_KEY}`,'content-type':'application/json','x-mcp-info-owner':'1','x-mcp-rate-scope':'forged','x-mcp-tool-scope':'forged'},
      body:JSON.stringify({jsonrpc:'2.0',id:10,method:'tools/call',params:{name:'server_info',arguments:{}}})}),env,{waitUntil(){}});
    const h=forwarded[0].headers;
    assert.equal(h['x-mcp-info-owner'],tier==='full'?'1':undefined);
    if(tier==='full')assert.equal(h['x-mcp-rate-scope'],undefined);
    else{
      assert.deepEqual(JSON.parse(decodeURIComponent(h['x-mcp-tool-scope'])),{rules:[{tier,allow_tools:[],deny_tools:['patch_text']}],fullApp:false});
      assert.deepEqual(JSON.parse(decodeURIComponent(h['x-mcp-rate-scope'])).repos,[['o/one']]);
      assert.equal(h['x-mcp-token-pin'],'user');
      assert.equal(h['x-mcp-token-access'],'main');
    }
  }
});
const C = {
  read: ["get_file_contents", { owner: "me", repo: "a", path: "x" }],
  comment: ["add_issue_comment", { owner: "me", repo: "a", issue_number: 1, body: "hi" }],
  open_pr: ["create_pull_request", { owner: "me", repo: "a", head: "agent/x", base: "main", title: "t" }],
  write_main: ["create_or_update_file", { owner: "me", repo: "a", branch: "main", path: "src/a.js", content: "x", message: "m" }],
  write_agent: ["create_or_update_file", { owner: "me", repo: "a", branch: "agent/x", path: "src/a.js", content: "x", message: "m" }],
  write_copilot: ["create_or_update_file", { owner: "me", repo: "a", branch: "copilot/x", path: "src/a.js", content: "x", message: "m" }],
  write_claude: ["create_or_update_file", { owner: "me", repo: "a", branch: "claude/x", path: "src/a.js", content: "x", message: "m" }],
  workflow: ["create_or_update_file", { owner: "me", repo: "a", branch: "main", path: ".github/workflows/ci.yml", content: "x", message: "m" }],
  merge: ["merge_pull_request", { owner: "me", repo: "a", pullNumber: 1 }],
  delete_file: ["delete_file", { owner: "me", repo: "a", branch: "main", path: "a", message: "m" }],
  delete_repo: ["delete_repository", { owner: "me", repo: "a", confirm: "me/a" }],
  api_write: ["github_api", { method: "POST", path: "/repos/me/a/issues", body: { title: "t" } }],
  api_read: ["github_api", { method: "GET", path: "/repos/me/a" }],
  new_branch: ["create_branch", { owner: "me", repo: "a", branch: "feature/x", from_branch: "main" }],
};
const K = Object.keys(C);
// 1 = allowed, 0 = refused, in the order of K
const WANT = {
  "Risk 1: Reviewer (read-only)":                                  "1 0 0 0 0 0 0 0 0 0 0 0 1 0",
  "Risk 2: Commenter (issues and PR comments, no code)":           "1 1 1 0 0 0 0 0 0 0 0 0 1 0",
  "Risk 3: Branch writer (agent/* only)":                          "1 1 1 0 1 0 0 0 0 0 0 0 1 0",
  "Risk 4: Maintainer (any branch, no deleting)":                  "1 1 1 1 1 1 1 0 0 0 0 1 1 1",
  "Risk 5: Full access":                                           "1 1 1 1 1 1 1 0 1 1 1 1 1 1",
  "AI chat with writes (ChatGPT / Claude, no deletes)":            "1 1 1 1 1 1 1 0 0 0 0 0 1 1",
  "Risk 6: Full access + workflow files":                          "1 1 1 1 1 1 1 1 1 1 1 1 1 1",
  "Risk 7: Everything (workflows + other accounts' tokens)":       "1 1 1 1 1 1 1 1 1 1 1 1 1 1",
  "Like ChatGPT's GitHub app (read code)":                         "1 0 0 0 0 0 0 0 0 0 0 0 1 0",
  "Like Claude's GitHub integration (file contents only)":         "1 0 0 0 0 0 0 0 0 0 0 0 0 0",
  "Like GitHub MCP server, read-only mode":                        "1 0 0 0 0 0 0 0 0 0 0 0 0 0",
  "Like GitHub MCP server defaults (can merge and delete files)":  "1 1 1 1 1 1 1 0 1 1 0 0 0 1",
  "Like Copilot cloud agent (copilot/* branch, no merge)":         "1 1 1 0 0 1 0 0 0 0 0 0 1 0",
  "Like Claude Code GitHub Action (claude/* branch, no workflows)": "1 1 1 0 0 0 1 0 0 0 0 0 1 0",
};
test("preset matrix: each built-in allows exactly what it says (14 representative calls)", () => {
  assert.deepEqual(Object.keys(BUILTIN_PRESETS).sort(), Object.keys(WANT).sort(), "every preset is in the matrix");
  const base = normalizeProfile({ tier: "full", repos: ["me/*"], deny_tools: ["leftover"], allow_tools: ["leftover"] });
  const bad = [];
  for (const [name, f] of Object.entries(BUILTIN_PRESETS)) {
    const p = normalizeProfile(applyPreset(base, f));
    assert.deepEqual(p.repos, ["me/*"], `${name}: repos untouched`);
    const got = K.map((k) => (checkCall(p, C[k][0], C[k][1]).ok ? "1" : "0")).join(" ");
    if (got !== WANT[name]) bad.push(`${name}\n   want ${WANT[name]}\n   got  ${got}\n   (${K.join(" ")})`);
  }
  assert.equal(bad.join("\n"), "");
});
test("presets: full definitions, notes for each, risk order 1..5", () => {
  const set = ["tier", "write_branches", "deny_paths", "workflow_writes", "api_rules", "extra_tokens", "token_access", "allow_tools", "deny_tools"];
  for (const [n, f] of Object.entries(BUILTIN_PRESETS)) {
    for (const k of set) assert.ok(Object.prototype.hasOwnProperty.call(f, k), `${n} sets ${k}`);
    assert.ok(!("repos" in f), `${n} leaves repos alone`);
    assert.equal(f.workflow_writes, /^Risk [67]: /.test(n) ? "on" : "off", `${n}: only Risk 6 / 7 turn workflow writes on`);
    assert.ok(PRESET_NOTES[n] && PRESET_NOTES[n].length > 20, `${n} has a note`);
  }
  // the AI chat preset: gh, Actions triggers and other accounts' tokens are off
  const ai = BUILTIN_PRESETS["AI chat with writes (ChatGPT / Claude, no deletes)"];
  for (const t of ["gh_run", "actions_run_trigger"]) assert.ok(ai.deny_tools.includes(t), t);
  assert.equal(ai.extra_tokens, "none");
  const ladder = Object.keys(BUILTIN_PRESETS).filter((n) => n.startsWith("Risk "));
  assert.deepEqual(ladder.map((n) => Number(n[5])), [1, 2, 3, 4, 5, 6, 7], "ladder names carry their risk number, in order");
  assert.equal(BUILTIN_PRESETS[ladder[6]].extra_tokens, "all");
  assert.equal(BUILTIN_PRESETS[ladder[5]].extra_tokens, "none");
  const risk = Object.entries(PRESET_NOTES).filter(([, t]) => /^Risk \d of 7/.test(t)).map(([, t]) => Number(t[5]));
  assert.deepEqual(risk, [1, 2, 3, 4, 5, 6, 7]);
});
