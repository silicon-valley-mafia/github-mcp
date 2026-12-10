// runner/ifc.mjs (#83 item 33): IFC labels on our tools' results, official schema; wiring in the runner handler.
import test from "node:test";
import assert from "node:assert/strict";
import { makeLabeler, joinSearch, repoOf, ifcEnabled, PT, PU, UT, UU } from "../ifc.mjs";
import * as A from "../aggregator.mjs";

const vis = { "o/priv": true, "o/pub": false, "o/odd": undefined }; // o/odd: reply without a visibility field
function rig({ env = {}, fail = new Set(), t = { now: 0 } } = {}) {
  const calls = [];
  const gh = async (m, url) => {
    calls.push(url);
    const k = url.replace(/^\/repos\//, "");
    if (fail.has(k) || !(k in vis)) { const e = new Error("GitHub API 404"); e.status = 404; throw e; }
    return { data: { private: vis[k] } };
  };
  const l = makeLabeler({ gh, env, now: () => t.now });
  return { ...l, calls, t };
}

test("labels: official schema and lattice", () => {
  assert.deepEqual(PT, { integrity: "trusted", confidentiality: "private" });
  assert.deepEqual(UU, { integrity: "untrusted", confidentiality: "public" });
  assert.deepEqual(joinSearch([]), UU);
  assert.deepEqual(joinSearch([false, false]), UU);
  assert.deepEqual(joinSearch([true, true]), PT);
  assert.deepEqual(joinSearch([true, false]), PU);
  assert.equal(ifcEnabled({}), true);
  assert.equal(ifcEnabled({ IFC_LABELS: " OFF " }), false);
  assert.equal(ifcEnabled({ IFC_LABELS: "junk" }), true);
});

test("content tools: private -> private+trusted, public -> public+untrusted", async () => {
  const l = rig();
  assert.deepEqual(await l.labelFor("read_file_any_size", { owner: "o", repo: "priv", path: "a" }, {}), PT);
  assert.deepEqual(await l.labelFor("read_issue_comments", { owner: "o", repo: "pub", number: 1 }, {}), UU);
  assert.deepEqual(await l.labelFor("fetch", { id: "o/pub#3" }, {}), UU);
  assert.deepEqual(await l.labelFor("fetch", { id: "https://github.com/o/priv/blob/main/x" }, {}), PT);
  assert.deepEqual(await l.labelFor("github_api", { path: "/repos/o/pub/issues" }, {}), UU);
  assert.deepEqual(await l.labelFor("milestones", { owner: "o", repo: "pub", action: "list" }, {}), UU);
});

test("metadata tools: integrity trusted, confidentiality from the repo; server tools private+trusted", async () => {
  const l = rig();
  assert.deepEqual(await l.labelFor("commit_files", { owner: "o", repo: "pub" }, {}), UT);
  assert.deepEqual(await l.labelFor("commit_files", { owner: "o", repo: "priv" }, {}), PT);
  assert.deepEqual(await l.labelFor("milestones", { owner: "o", repo: "pub", action: "create" }, {}), UT);
  assert.deepEqual(await l.labelFor("server_info", {}, {}), PT);
  assert.deepEqual(await l.labelFor("create_repository_from_template", {}, { private: false }), UT);
  assert.equal(await l.labelFor("create_repository_from_template", {}, {}), null);
  assert.equal(l.calls.length, 2, "server / template labels need no lookup; o/pub and o/priv once each");
});

test("search: joined over result repos; any failed lookup = no label", async () => {
  const l = rig();
  const res = (...ids) => ({ results: ids.map((id) => ({ id, title: id, url: "u" })) });
  assert.deepEqual(await l.labelFor("search", { query: "x" }, res("o/pub", "o/pub#1")), UU);
  assert.deepEqual(await l.labelFor("search", { query: "x" }, res("o/priv:a.md", "o/pub")), PU);
  assert.deepEqual(await l.labelFor("search", { query: "x" }, res("o/priv")), PT);
  assert.deepEqual(await l.labelFor("search", { query: "x" }, res()), UU);
  assert.equal(await l.labelFor("search", { query: "x" }, res("o/pub", "o/gone")), null);
});

test("unknown tool, no repo, failed lookup, disabled -> no label; counts", async () => {
  const l = rig({ fail: new Set(["o/priv"]) });
  assert.equal(await l.labelFor("get_me", {}, {}), null);
  assert.equal(await l.labelFor("read_file_any_size", {}, {}), null);
  assert.equal(await l.labelFor("github_api", { path: "/user" }, {}), null);
  assert.equal(await l.labelFor("read_blob", { owner: "o", repo: "priv" }, {}), null);
  assert.equal(await l.labelFor("read_blob", { owner: "o", repo: "odd" }, {}), null, "no visibility in the reply = unknown, not public");
  const s = l.stats();
  assert.equal(s.unlabelled, 5);
  assert.equal(s.lookup_failures, 2);
  const off = rig({ env: { IFC_LABELS: "off" } });
  assert.equal(await off.labelFor("server_info", {}, {}), null);
  assert.equal(off.calls.length, 0);
});

test("visibility cache: one lookup per repo per 10 minutes, case-insensitive", async () => {
  const t = { now: 0 };
  const l = rig({ t });
  await l.labelFor("list_files", { owner: "o", repo: "pub" }, {});
  await l.labelFor("grep_repo", { owner: "O", repo: "PUB" }, {});
  assert.equal(l.calls.length, 1);
  t.now = 599999;
  await l.labelFor("grep_repo", { owner: "o", repo: "pub" }, {});
  assert.equal(l.calls.length, 1);
  t.now = 600000;
  await l.labelFor("grep_repo", { owner: "o", repo: "pub" }, {});
  assert.equal(l.calls.length, 2);
  assert.equal(l.stats().cached_repos, 1);
});

test("repoOf", () => {
  assert.deepEqual(repoOf("list_files", { owner: "a", repo: "b" }), { owner: "a", repo: "b" });
  assert.deepEqual(repoOf("github_api", { path: "/repos/a/b/pulls?x=1" }), { owner: "a", repo: "b" });
  assert.equal(repoOf("github_api", { path: "/search/code" }), null);
  assert.equal(repoOf("fetch", { id: "bad id" }), null);
  assert.equal(repoOf("milestones", { action: "list" }), null);
});

test("runner handler: _meta.ifc on successful custom results only; official feature list follows IFC_LABELS", async () => {
  if (!A.CUSTOM_TOOLS.some((c) => c.name === "zz_ifc_tool")) A.CUSTOM_TOOLS.push({ name: "zz_ifc_tool", inputSchema: { type: "object" } }, { name: "zz_ifc_fail", inputSchema: { type: "object" } });
  const seen = [];
  const h = A.createHandler({ runnerKey: "rk-123456789012345", token: "t", gmsUrl: "x",
    tools: { zz_ifc_tool: async () => ({ ok: 1 }), zz_ifc_fail: async () => { throw new Error("nope"); } },
    callOfficialImpl: async (_u, _t, msg) => ({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } }),
    ifcLabel: async (name, args, out) => { seen.push([name, args, out]); return PT; } });
  const call = async (name) => {
    let out = "";
    const req = (async function* () { yield Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { a: 1 } } })); })();
    req.headers = { "x-runner-key": "rk-123456789012345" }; req.method = "POST"; req.url = "/mcp";
    await h.http(req, { writeHead: () => {}, end: (b) => { out = b; } });
    return JSON.parse(out).result;
  };
  assert.deepEqual((await call("zz_ifc_tool"))._meta, { ifc: PT });
  assert.deepEqual(seen, [["zz_ifc_tool", { a: 1 }, { ok: 1 }]]);
  const f = await call("zz_ifc_fail");
  assert.equal(f.isError, true);
  assert.equal(f._meta, undefined);
  assert.equal(A.gmsFeatures({ GMS_EXTRA_FEATURES: "none" }), "mcp_apps_disable_form_deferral,ifc_labels");
  assert.equal(A.gmsFeatures({ IFC_LABELS: "Off", GMS_EXTRA_FEATURES: "" }), "mcp_apps_disable_form_deferral");
  // F8: optional official tools on by default; overridable; junk names dropped
  assert.equal(A.gmsFeatures({}), "mcp_apps_disable_form_deferral,ifc_labels,issue_artifacts,pull_request_artifacts,file_blame,duplicate_detection");
  assert.equal(A.gmsFeatures({ IFC_LABELS: "off", GMS_EXTRA_FEATURES: " File_Blame , bad-name!, " }), "mcp_apps_disable_form_deferral,file_blame");
  assert.deepEqual(A.extraFeatures({}), A.EXTRA_FEATURES_DEFAULT.split(","));
});
