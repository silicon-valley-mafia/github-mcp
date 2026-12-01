import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { gitBlobSha, CUSTOM_TOOLS } from "../aggregator.mjs";
import { EXTRA_TOOLS, makeExtraTools, untar } from "../extra-tools.mjs";
import { addExtraTools, buildHandler } from "../server.mjs";

process.env.ALLOWED_OWNERS = "me";

// Fake GitHub: routes = [[method, regex, handler(url, body, opts)]]; unknown calls fail like a 404.
function fakeGh(routes) {
  const calls = [];
  const gh = async (method, url, body, opts = {}) => {
    calls.push({ method, url, body, opts });
    for (const [m, re, fn] of routes) if (m === method && re.test(url)) return fn(url, body, opts);
    const e = new Error(`GitHub API 404: no route ${method} ${url}`); e.status = 404; throw e;
  };
  gh.calls = calls;
  return gh;
}
const ok = (data, status = 200) => ({ status, data });

// Tiny tar writer for the tests (ustar header + optional pax path record).
function tarEntry(name, data, type = "0") {
  const h = Buffer.alloc(512);
  h.write(name.slice(0, 99), 0, "utf8");
  h.write("0000644\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
  h.write(data.length.toString(8).padStart(11, "0") + "\0", 124);
  h.write("00000000000\0", 136);
  h.write(type, 156);
  h.write("ustar\0", 257); h.write("00", 263);
  h.fill(" ", 148, 156);
  let sum = 0; for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  const pad = Buffer.alloc(Math.ceil(data.length / 512) * 512 - data.length);
  return Buffer.concat([h, data, pad]);
}
function pax(path) {
  const rec = (s) => { let n = s.length + 3; for (;;) { const t = `${n} ${s}\n`; if (Buffer.byteLength(t) === n) return t; n = Buffer.byteLength(t); } };
  return tarEntry("pax", Buffer.from(rec(`path=${path}`)), "x");
}
function tarball(files) {
  const parts = [tarEntry("pax_global_header", Buffer.from("52 comment=abc\n"), "g")];
  for (const [p, d] of files) {
    if (p.length > 99) parts.push(pax(p));
    parts.push(tarEntry(p, Buffer.isBuffer(d) ? d : Buffer.from(d)));
  }
  parts.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(parts));
}

// commitChanges routes for owner me / repo r / branch main.
function commitRoutes(fileBytes, captured) {
  return [
    ["GET", /\/git\/ref\/heads\/main$/, () => ok({ object: { sha: "a".repeat(40) } })],
    ["GET", /\/git\/commits\//, () => ok({ tree: { sha: "t".repeat(40) } })],
    ["GET", /\/contents\/notes\.md\?ref=/, () => fileBytes],
    ["POST", /\/git\/blobs$/, (u, b) => { const buf = Buffer.from(b.content, "base64"); captured.bytes = buf; return ok({ sha: gitBlobSha(buf) }); }],
    ["POST", /\/git\/trees$/, () => ok({ sha: "b".repeat(40) })],
    ["POST", /\/git\/commits$/, () => ok({ sha: "c".repeat(40) })],
    ["PATCH", /\/git\/refs\/heads\/main$/, () => ok({}, 200)],
  ];
}

test("extra tools: unique names, schemas, an implementation each, no clash with the base tools", () => {
  const impl = makeExtraTools({ gh: fakeGh([]) });
  const names = EXTRA_TOOLS.map((t) => t.name);
  assert.equal(new Set(names).size, names.length);
  for (const t of EXTRA_TOOLS) {
    assert.equal(typeof impl[t.name], "function", t.name);
    assert.equal(t.inputSchema.type, "object");
    assert.ok(t.description.length > 40);
  }
  assert.deepEqual(names.filter((n) => CUSTOM_TOOLS.slice(0, 6).some((c) => c.name === n)), []);
});

test("server: extra tools appear in tools/list next to the base tools", async () => {
  const all = addExtraTools();
  for (const n of ["read_file_any_size", "write_binary", "grep_repo", "patch_text", "delete_branch"]) assert.ok(all.includes(n), n);
  const h = buildHandler({ runnerKey: "k".repeat(20), token: "t", gmsUrl: "http://x/", remote: null, gh: fakeGh([]) });
  assert.ok(h.state);
});

test("read_blob: exact bytes by sha, flags a mismatch", async () => {
  const bytes = Buffer.from([0, 1, 2, 255, 10]);
  const sha = gitBlobSha(bytes);
  const gh = fakeGh([["GET", /\/git\/blobs\//, () => bytes]]);
  const out = await makeExtraTools({ gh }).read_blob({ owner: "me", repo: "r", blob_sha: sha });
  assert.equal(out.matches_sha, true);
  assert.equal(Buffer.from(out.content_base64, "base64").equals(bytes), true);
  const bad = await makeExtraTools({ gh }).read_blob({ owner: "me", repo: "r", blob_sha: "f".repeat(40), as: "none" });
  assert.equal(bad.matches_sha, false);
  await assert.rejects(makeExtraTools({ gh }).read_blob({ owner: "me", repo: "r", blob_sha: "abc" }), /40-character/);
  await assert.rejects(makeExtraTools({ gh }).read_blob({ owner: "other", repo: "r", blob_sha: sha }), /not allowed/);
});

test("untar: ustar names, pax long names, skips headers", () => {
  const long = "repo-abc/" + "d/".repeat(60) + "deep.txt";
  const files = [...untar(zlib.gunzipSync(tarball([["repo-abc/a.txt", "hi"], [long, "deep"]])))];
  assert.deepEqual(files.map((f) => f.path), ["repo-abc/a.txt", long]);
  assert.equal(files[1].data.toString(), "deep");
});

test("grep_repo: one archive download, text matches, binary skipped, context", async () => {
  const tgz = tarball([
    ["me-r-abc/src/a.v", "module a;\n  wire foo;\nendmodule\n"],
    ["me-r-abc/docs/b.md", "no match here\nFOO in caps\n"],
    ["me-r-abc/bin.dat", Buffer.from([1, 0, 2, 102, 111, 111])],
  ]);
  const gh = fakeGh([["GET", /^\/repos\/me\/r$/, () => ok({ default_branch: "main" })], ["GET", /\/tarball\/main$/, () => tgz]]);
  const t = makeExtraTools({ gh });
  let out = await t.grep_repo({ owner: "me", repo: "r", pattern: "foo", context: 1 });
  assert.equal(out.match_count, 1);
  assert.deepEqual(out.matches[0], { path: "src/a.v", line: 2, text: "  wire foo;", before: ["module a;"], after: ["endmodule"] });
  assert.equal(out.skipped_binary, 1);
  out = await t.grep_repo({ owner: "me", repo: "r", pattern: "foo", ignore_case: true, ref: "main" });
  assert.equal(out.match_count, 2);
  out = await t.grep_repo({ owner: "me", repo: "r", pattern: "^module\\s", regex: true, path_regex: "\\.v$", ref: "main" });
  assert.equal(out.files_with_matches, 1);
  assert.equal(gh.calls.filter((c) => c.url.includes("/tarball/")).length, 3);
});

test("patch_text: exact replacements in one commit; wrong count writes nothing", async () => {
  const cap = {};
  const file = Buffer.from("# Notes\r\nstatus: old\r\nend\r\n");
  const gh = fakeGh(commitRoutes(file, cap));
  const t = makeExtraTools({ gh });
  const out = await t.patch_text({ owner: "me", repo: "r", path: "notes.md", branch: "main", message: "m", edits: [{ old: "status: old", new: "status: new" }] });
  assert.equal(out.written, true);
  assert.equal(cap.bytes.toString(), "# Notes\r\nstatus: new\r\nend\r\n");
  const gh2 = fakeGh(commitRoutes(file, {}));
  await assert.rejects(makeExtraTools({ gh: gh2 }).patch_text({ owner: "me", repo: "r", path: "notes.md", branch: "main", message: "m", edits: [{ old: "\r\n", new: "\n" }] }), /found 3 time/);
  assert.equal(gh2.calls.some((c) => c.method === "PATCH"), false);
  const cap3 = {};
  await makeExtraTools({ gh: fakeGh(commitRoutes(file, cap3)) }).patch_text({ owner: "me", repo: "r", path: "notes.md", branch: "main", message: "m", edits: [{ old: "\r\n", new: "\n", count: 0 }] });
  assert.equal(cap3.bytes.toString(), "# Notes\nstatus: old\nend\n");
  await assert.rejects(t.patch_text({ owner: "me", repo: "r", path: ".github/workflows/x.yml", branch: "main", message: "m", edits: [{ old: "a", new: "b" }] }), /refused/);
});

test("delete_repository needs confirm = owner/repo", async () => {
  const gh = fakeGh([["GET", /^\/repos\/me\/r$/, () => ok({ full_name: "me/r", private: true, size: 1 })], ["DELETE", /^\/repos\/me\/r$/, () => ok(null, 204)]]);
  const t = makeExtraTools({ gh });
  await assert.rejects(t.delete_repository({ owner: "me", repo: "r", confirm: "me/other" }), /confirm/);
  assert.equal(gh.calls.length, 0);
  const out = await t.delete_repository({ owner: "me", repo: "r", confirm: "me/r" });
  assert.equal(out.deleted, true);
});

// Stateful fake of GitHub refs: REST reads + GraphQL updateRefs with GitHub's beforeOid / force rules.
// race(ref) runs just before the mutation is applied, to simulate another writer in between.
function refStore(initial, { ancestors = {}, race = null, dropAfterApply = false } = {}) {
  const refs = { ...initial };
  const Z = "0".repeat(40);
  const isFF = (from, to) => (ancestors[to] || []).includes(from);
  const gh = fakeGh([
    ["GET", /^\/repos\/me\/r$/, () => ok({ default_branch: "main", node_id: "R_1" })],
    ["GET", /\/git\/ref\//, (u) => {
      const name = decodeURIComponent(u.split("/git/ref/")[1]);
      return name in refs ? ok({ object: { sha: refs[name] } }) : ok({ message: "Not Found" }, 404);
    }],
    ["POST", /^\/graphql$/, (u, b) => {
      assert.match(b.query, /updateRefs/);
      assert.equal(b.variables.id, "R_1");
      const up = b.variables.u[0];
      const name = up.name.replace(/^refs\//, "");
      if (race) race(refs, name);
      const cur = name in refs ? refs[name] : Z;
      if (up.beforeOid !== cur) return ok({ data: null, errors: [{ message: "Something went wrong while executing your query." }] });
      if (up.afterOid === Z) delete refs[name];
      else {
        if (cur !== Z && !up.force && !isFF(cur, up.afterOid)) return ok({ data: { updateRefs: null }, errors: [{ type: "UNPROCESSABLE", message: "rejecting non-fast forward update" }] });
        refs[name] = up.afterOid;
      }
      if (dropAfterApply) throw new Error("fetch failed: socket hang up");
      return ok({ data: { updateRefs: { clientMutationId: null } } });
    }],
  ]);
  gh.refs = refs;
  return gh;
}
const A = "a".repeat(40), B = "b".repeat(40), C = "c".repeat(40);
const mut = (gh) => gh.calls.filter((c) => c.url === "/graphql");

test("delete_branch refuses the default branch and returns a restore recipe", async () => {
  const gh = refStore({ "heads/main": A, "heads/feat/x": B });
  const t = makeExtraTools({ gh });
  await assert.rejects(t.delete_branch({ owner: "me", repo: "r", branch: "main" }), /default branch/);
  assert.equal(mut(gh).length, 0);
  const out = await t.delete_branch({ owner: "me", repo: "r", branch: "feat/x" });
  assert.equal(out.deleted, true);
  assert.deepEqual(out.restore, { tool: "update_ref", ref: "heads/feat/x", sha: B, create_if_missing: true });
  assert.equal("heads/feat/x" in gh.refs, false);
  assert.equal(mut(gh)[0].body.variables.u[0].beforeOid, B, "delete is compare-and-swap");
  assert.equal((await t.delete_branch({ owner: "me", repo: "r", branch: "nope" })).reason, "branch not found");
});

test("delete_branch: a push between check and delete keeps the branch (nothing lost)", async () => {
  const gh = refStore({ "heads/main": A, "heads/w": B }, { race: (refs, n) => { if (n === "heads/w") refs[n] = C; } });
  await assert.rejects(makeExtraTools({ gh }).delete_branch({ owner: "me", repo: "r", branch: "w" }), /moved to c{40}.*nothing deleted/);
  assert.equal(gh.refs["heads/w"], C);
  const gh2 = refStore({ "heads/main": A, "heads/w": B });
  await assert.rejects(makeExtraTools({ gh: gh2 }).delete_branch({ owner: "me", repo: "r", branch: "w", expected_sha: C }), /not c{40}/);
  assert.equal(mut(gh2).length, 0);
});

test("delete_branch: deleted by someone else meanwhile / dropped connection are reported truthfully", async () => {
  const gh = refStore({ "heads/main": A, "heads/w": B }, { race: (refs, n) => { delete refs[n]; } });
  const out = await makeExtraTools({ gh }).delete_branch({ owner: "me", repo: "r", branch: "w" });
  assert.equal(out.deleted, false);
  assert.match(out.reason, /someone else/);
  const gh2 = refStore({ "heads/main": A, "heads/w": B }, { dropAfterApply: true });
  const out2 = await makeExtraTools({ gh: gh2 }).delete_branch({ owner: "me", repo: "r", branch: "w" });
  assert.equal(out2.deleted, true);
  assert.match(out2.note, /connection dropped/);
});

test("update_ref: fast-forward only unless force; create_if_missing", async () => {
  const gh = refStore({ "heads/main": A }, { ancestors: { [C]: [A] } });
  const t = makeExtraTools({ gh });
  await assert.rejects(t.update_ref({ owner: "me", repo: "r", ref: "main", sha: B }), /force: true/);
  assert.equal(gh.refs["heads/main"], A);
  const ff = await t.update_ref({ owner: "me", repo: "r", ref: "main", sha: C });
  assert.equal(ff.updated, true);
  const out = await t.update_ref({ owner: "me", repo: "r", ref: "refs/heads/main", sha: B, force: true });
  assert.equal(out.old_sha, C);
  assert.equal(out.forced, true);
  assert.equal(gh.refs["heads/main"], B);
  assert.deepEqual(out.undo, { tool: "update_ref", ref: "heads/main", sha: C, force: true, expected_sha: B });
  await assert.rejects(t.update_ref({ owner: "me", repo: "r", ref: "tags/v1", sha: B }), /create_if_missing/);
  assert.equal((await t.update_ref({ owner: "me", repo: "r", ref: "tags/v1", sha: B, create_if_missing: true })).created, true);
  assert.equal(gh.refs["tags/v1"], B);
  assert.equal((await t.update_ref({ owner: "me", repo: "r", ref: "main", sha: B })).updated, false);
});

test("update_ref: expected_sha never creates a missing ref", async () => {
  const gh = refStore({ "heads/main": A });
  await assert.rejects(makeExtraTools({ gh }).update_ref({ owner: "me", repo: "r", ref: "gone", sha: B, expected_sha: A, create_if_missing: true }), /does not exist.*nothing changed/);
  assert.equal("heads/gone" in gh.refs, false);
  assert.equal(mut(gh).length, 0);
});

test("update_ref force: a push in between is not overwritten", async () => {
  const gh = refStore({ "heads/main": A }, { race: (refs, n) => { refs[n] = C; } });
  await assert.rejects(makeExtraTools({ gh }).update_ref({ owner: "me", repo: "r", ref: "main", sha: B, force: true }), /moved to c{40}.*nothing changed/);
  assert.equal(gh.refs["heads/main"], C, "the other writer's commit survives");
});

test("update_ref create: someone else creating the ref first is not overwritten", async () => {
  const gh = refStore({ "heads/main": A }, { race: (refs, n) => { refs[n] = C; } });
  await assert.rejects(makeExtraTools({ gh }).update_ref({ owner: "me", repo: "r", ref: "new", sha: B, create_if_missing: true }), /created by someone else/);
  assert.equal(gh.refs["heads/new"], C);
  assert.equal(mut(gh)[0].body.variables.u[0].beforeOid, "0".repeat(40));
});

test("update_ref: dropped connection after GitHub applied the move reports success", async () => {
  const gh = refStore({ "heads/main": A }, { ancestors: { [B]: [A] }, dropAfterApply: true });
  const out = await makeExtraTools({ gh }).update_ref({ owner: "me", repo: "r", ref: "main", sha: B });
  assert.equal(out.updated, true);
  assert.match(out.note, /connection dropped/);
});

test("update_repository sends only the given fields; topics separately", async () => {
  let body = null; let topics = null;
  const gh = fakeGh([
    ["PATCH", /^\/repos\/me\/r$/, (u, b) => { body = b; return ok({ full_name: "me/r", owner: { login: "me" }, name: "r", private: false, default_branch: "dev", archived: false }); }],
    ["PUT", /\/topics$/, (u, b) => { topics = b; return ok({ names: b.names }); }],
  ]);
  const out = await makeExtraTools({ gh }).update_repository({ owner: "me", repo: "r", default_branch: "dev", has_wiki: false, topics: ["MCP"] });
  assert.deepEqual(body, { default_branch: "dev", has_wiki: false });
  assert.deepEqual(topics, { names: ["mcp"] });
  assert.deepEqual(out.changed, ["default_branch", "has_wiki", "topics"]);
  await assert.rejects(makeExtraTools({ gh }).update_repository({ owner: "me", repo: "r" }), /nothing to change/);
});

test("issue_dependencies and sub_issues: resolve ids, lean output", async () => {
  const posted = [];
  const issue = (n) => ({ number: n, id: 1000 + n, title: `t${n}`, state: "open", repository_url: "https://api.github.com/repos/me/r", html_url: `h${n}`, repository: { big: "x".repeat(5000) } });
  const gh = fakeGh([
    ["GET", /\/issues\/\d+$/, (u) => ok(issue(Number(u.split("/").pop())))],
    ["POST", /\/dependencies\/blocked_by$/, (u, b) => { posted.push(b); return ok({}); }],
    ["GET", /\/dependencies\/blocked_by/, () => ok([issue(7)])],
    ["POST", /\/sub_issues$/, (u, b) => { posted.push(b); return ok({}); }],
    ["GET", /\/sub_issues\?/, () => ok([issue(9)])],
  ]);
  const t = makeExtraTools({ gh });
  const d = await t.issue_dependencies({ owner: "me", repo: "r", issue_number: 3, action: "add_blocked_by", blocking_issue_number: 7 });
  assert.deepEqual(posted[0], { issue_id: 1007 });
  assert.deepEqual(d.blocked_by, [{ number: 7, id: 1007, title: "t7", state: "open", repo: "me/r", html_url: "h7" }]);
  const s = await t.sub_issues({ owner: "me", repo: "r", issue_number: 3, action: "add", sub_issue_number: 9 });
  assert.deepEqual(posted[1], { sub_issue_id: 1009 });
  assert.ok(JSON.stringify(s).length < 400, "lean output");
});
