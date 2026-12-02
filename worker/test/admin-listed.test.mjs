// Owner 2026-12-02: "Tools listed directly" is toggled on the admin page (or by an LLM via the repo variable
// LISTED_TOOLS + worker-settings). The page applies it at once AND writes the repo variable (source of truth).
import test from "node:test";
import assert from "node:assert/strict";
import worker, { _resetMemory, _resetSettings } from "../src/index.js";
import { sha256hex, setRepoVariable } from "../src/admin.js";
import { DEFAULT_LISTED, PREFIX_CORE } from "../src/listing.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa";
const RUNNER_KEY = "runner-key-xxxxxxxxxxxxxxxx";
const PASSCODE = "one-time-passcode-123456";
const SALT = "00112233445566778899aabbccddeeff";
const MASTER = "master-password-long-enough";
function kv(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, JSON.stringify(v)]));
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
const TOOLS = [...PREFIX_CORE, ...DEFAULT_LISTED, "list_issues", "get_job_logs"].map((name) => ({ name, inputSchema: { type: "object" } }));
const setup = () => { _resetMemory(); _resetSettings(); return { MCP_KEY: KEY, RUNNER_KEY, GH_REPO: "o/github-mcp", MCP_GH_PAT: "pat", ADMIN_MASTER_PASSWORD: MASTER, AUDIT: "off", PROFILE_SNAPSHOTS: "off", STATE: kv({ tools: { hash: "h", tools: TOOLS, at: 1 } }) }; };
let calls = [];
let answer = () => 204;
globalThis.fetch = async (url, init = {}) => {
  calls.push({ url: String(url), method: init.method || "GET", auth: init.headers && init.headers.authorization, body: init.body ? JSON.parse(init.body) : null });
  return new Response(null, { status: answer(String(url), init.method) });
};
const ctx = { waitUntil() {} };
async function call(env, path, { method = "POST", body, headers = {}, cookie } = {}) {
  const h = { ...headers };
  if (body !== undefined) { h["content-type"] = "application/json"; h["x-admin"] = "1"; }
  if (cookie) h.cookie = cookie;
  const r = await worker.fetch(new Request("https://x.workers.dev" + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  let d = null; try { d = await r.clone().json(); } catch {}
  return { r, d };
}
async function loggedIn(env) {
  await call(env, "/admin/control", { body: { action: "enable", pass_hash: await sha256hex(SALT + PASSCODE), salt: SALT }, headers: { "x-runner-key": RUNNER_KEY } });
  const lg = await call(env, "/admin/login", { body: { passcode: PASSCODE, password: MASTER } });
  return (lg.r.headers.get("set-cookie") || "").split(";")[0];
}
const list = async (env) => (await call(env, "/mcp", { body: { jsonrpc: "2.0", id: 1, method: "tools/list" }, headers: { authorization: "Bearer " + KEY } })).d.result.tools.map((t) => t.name);
const varCalls = () => calls.filter((c) => c.url.includes("/actions/variables"));

test("admin page: needs login; state shows the current list", async () => {
  const env = setup();
  assert.equal((await call(env, "/admin/api/listed", { body: { value: "none" } })).r.status, 404, "page off");
  const cookie = await loggedIn(env);
  assert.equal((await call(env, "/admin/api/listed", { body: { value: "none" } })).r.status, 401, "no session");
  const st = (await call(env, "/admin/api/state", { method: "GET", cookie })).d;
  assert.deepEqual(st.listed, { value: "", names: DEFAULT_LISTED, defaults: DEFAULT_LISTED });
});

test("admin page 'none': applied at once, repo variable created (PATCH 404 -> POST), tools/list shrinks", async () => {
  const env = setup();
  const cookie = await loggedIn(env);
  calls = []; answer = (u, m) => (m === "PATCH" ? 404 : m === "POST" ? 201 : 204);
  const r = await call(env, "/admin/api/listed", { body: { value: "none" }, cookie });
  assert.equal(r.r.status, 200);
  assert.equal(r.d.variable, "created");
  assert.equal(r.d.warning, undefined);
  const v = varCalls();
  assert.deepEqual(v.map((c) => [c.method, c.url.replace("https://api.github.com/repos/o/github-mcp/actions/variables", "")]), [["PATCH", "/LISTED_TOOLS"], ["POST", ""]]);
  assert.deepEqual(v[1].body, { name: "LISTED_TOOLS", value: "none" });
  assert.equal(v[1].auth, "Bearer pat");
  const n = await list(env);
  for (const d of DEFAULT_LISTED) assert.ok(!n.includes(d), d);
  const st = (await call(env, "/admin/api/state", { method: "GET", cookie })).d;
  assert.equal(st.listed.value, "none");
  assert.match(st.log[0].what, /tools listed directly: none \(repo variable created\)/);
});

test("admin page custom list -> PATCH; default -> DELETE; invalid refused before anything is written", async () => {
  const env = setup();
  const cookie = await loggedIn(env);
  calls = []; answer = () => 204;
  let r = await call(env, "/admin/api/listed", { body: { value: "delete_repository, get_job_logs" }, cookie });
  assert.equal(r.d.variable, "updated");
  assert.deepEqual(varCalls()[0].body, { name: "LISTED_TOOLS", value: "delete_repository,get_job_logs" });
  let n = await list(env);
  assert.ok(n.includes("get_job_logs") && n.includes("delete_repository") && !n.includes("sub_issues"));
  calls = [];
  r = await call(env, "/admin/api/listed", { body: { value: "" }, cookie });
  assert.equal(r.d.variable, "deleted");
  assert.deepEqual(varCalls().map((c) => c.method), ["DELETE"]);
  n = await list(env);
  for (const d of DEFAULT_LISTED) assert.ok(n.includes(d), d);
  calls = [];
  r = await call(env, "/admin/api/listed", { body: { value: "bad name!" }, cookie });
  assert.equal(r.r.status, 400);
  assert.equal(varCalls().length, 0);
});

test("variable write refused: still applied, with a warning", async () => {
  const env = setup();
  const cookie = await loggedIn(env);
  answer = () => 403;
  const r = await call(env, "/admin/api/listed", { body: { value: "none" }, cookie });
  assert.equal(r.r.status, 200);
  assert.match(r.d.variable, /^error: GitHub answered 403/);
  assert.match(r.d.warning, /next worker-settings run or deploy will put back/);
  assert.ok(!(await list(env)).includes("sub_issues"));
});

test("setRepoVariable: DELETE of a missing variable is 'unchanged'; no PAT -> error", async () => {
  answer = () => 404;
  assert.equal(await setRepoVariable({ GH_REPO: "o/r", MCP_GH_PAT: "p" }, "X", ""), "unchanged");
  assert.match(await setRepoVariable({ GH_REPO: "o/r" }, "X", "v"), /^error/);
});
