import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { gitBlobSha, sha256, CUSTOM_TOOLS } from "../aggregator.mjs";
import { EXTRA_TOOLS, makeExtraTools as createTools, untar } from "../extra-tools.mjs";
import { addExtraTools, buildHandler } from "../server.mjs";

process.env.ALLOWED_OWNERS = "me";
// Unit-test the drain in isolation. Archive integration has dedicated tests.
const makeExtraTools=options=>createTools({...options,resolveArchive:async()=>null});
delete process.env.HOUSEKEEPING_BACKUP_REPO; delete process.env.LOG_KEEP_REPO;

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
    ["GET", /\/contents\?ref=/, () => ok([{ name: "notes.md", type: "file" }])],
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
  const tail = await makeExtraTools({ gh }).read_blob({ owner: "me", repo: "r", blob_sha: sha, offset: -2, as: "base64" });
  assert.deepEqual([tail.slice.offset, tail.slice.length, tail.content_base64], [3, 2, Buffer.from([255, 10]).toString("base64")]);
  const past = await makeExtraTools({ gh }).read_blob({ owner: "me", repo: "r", blob_sha: sha, offset: 9 });
  assert.match(past.content_note, /offset 9 is at or past the end of the file \(5 bytes\)/);
  await assert.rejects(makeExtraTools({ gh }).read_blob({ owner: "me", repo: "r", blob_sha: sha, length: -1 }), /length -1/);
  const bad = await makeExtraTools({ gh }).read_blob({ owner: "me", repo: "r", blob_sha: "f".repeat(40), as: "none" });
  assert.equal(bad.matches_sha, false);
  await assert.rejects(makeExtraTools({ gh }).read_blob({ owner: "me", repo: "r", blob_sha: "abc" }), /40-character/);
  await assert.rejects(makeExtraTools({ gh }).read_blob({ owner: "me", repo: "r", blob_sha: "z".repeat(40) }), /40-character sha \(hexadecimal: 0-9, a-f\)/);
  await assert.rejects(makeExtraTools({ gh }).read_blob({ owner: "other", repo: "r", blob_sha: sha }), /not allowed/);
});

test("read_blob: too-big slice lists the exact read_blob calls; following them rebuilds the bytes (#83 P2)", async () => {
  const bytes = Buffer.alloc(70000);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 7) & 255;
  const sha = gitBlobSha(bytes);
  const gh = fakeGh([["GET", /\/git\/blobs\//, () => bytes]]);
  const t = makeExtraTools({ gh });
  const out = await t.read_blob({ owner: "me", repo: "r", blob_sha: sha, name_hint: "x.bin" });
  assert.equal(out.content_base64, undefined);
  assert.match(out.content_note, /run the read_calls in order/);
  assert.deepEqual(out.read_calls.map((c) => [c.arguments.offset, c.arguments.length]), [[0, 30000], [30000, 30000], [60000, 10000]]);
  assert.deepEqual(out.read_calls[0], { tool: "read_blob", arguments: { owner: "me", repo: "r", blob_sha: sha, name_hint: "x.bin", offset: 0, length: 30000, max_inline_bytes: 30000 } });
  assert.equal(out.read_calls_next_offset, null);
  const parts = [];
  for (const c of out.read_calls) parts.push(Buffer.from((await t[c.tool](c.arguments)).content_base64, "base64"));
  assert.equal(sha256(Buffer.concat(parts)), out.sha256);
  const small = await t.read_blob({ owner: "me", repo: "r", blob_sha: sha, length: 10 });
  assert.equal(small.read_calls, undefined, "inline slices carry no calls");
  const none = await t.read_blob({ owner: "me", repo: "r", blob_sha: sha, as: "none" });
  assert.equal(none.read_calls, undefined);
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
  // path_prefix may name one file (before: 0 files scanned, no word)
  out = await t.grep_repo({ owner: "me", repo: "r", pattern: "foo", path_prefix: "src/a.v" });
  assert.deepEqual([out.files_scanned, out.match_count, out.note], [1, 1, undefined]);
  out = await t.grep_repo({ owner: "me", repo: "r", pattern: "foo", path_prefix: "/src/" });
  assert.deepEqual([out.files_scanned, out.match_count, out.note], [1, 1, undefined]);
  out = await t.grep_repo({ owner: "me", repo: "r", pattern: "foo", path_prefix: "src/a" });
  assert.equal(out.files_scanned, 0, "a prefix is a path, not a string prefix");
  assert.match(out.note, /no files under path_prefix "src\/a" at main/);
});

test("grep_repo: long lines show the part around the match, marked, never silently cut", async () => {
  const long = "a".repeat(500) + "NEEDLE" + "b".repeat(100);
  const short = "x".repeat(250);
  const tgz = tarball([["me-r-abc/log.jsonl", `${short}\n${long}\n${"c".repeat(400)}\n`]]);
  const gh = fakeGh([["GET", /^\/repos\/me\/r$/, () => ok({ default_branch: "main" })], ["GET", /\/tarball\/main$/, () => tgz]]);
  const t = makeExtraTools({ gh });
  let out = await t.grep_repo({ owner: "me", repo: "r", pattern: "NEEDLE", context: 1 });
  const m = out.matches[0];
  assert.ok(m.text.includes("NEEDLE"), "the match itself is shown: " + m.text);
  assert.match(m.text, /^\u2026a+NEEDLEb+(\u2026)? \[line is 606 chars\]$/);
  assert.equal(m.before[0], short, "a short line is unchanged");
  assert.match(m.after[0], /^c{300}\u2026 \[line is 400 chars\]$/, "a long context line is marked");
  out = await t.grep_repo({ owner: "me", repo: "r", pattern: "NEE+DLE", regex: true });
  assert.ok(out.matches[0].text.includes("NEEDLE"), "regex match shown too");
  out = await t.grep_repo({ owner: "me", repo: "r", pattern: "NEEDLE", max_line_chars: 5000 });
  assert.equal(out.matches[0].text, long, "max_line_chars shows the whole line");
  out = await t.grep_repo({ owner: "me", repo: "r", pattern: "aaaa" });
  assert.match(out.matches[0].text, /^a{300}\u2026 \[line is 606 chars\]$/, "a match near the start keeps the start");
});

test("grep_repo: files skipped as too large are named in a hint, never a silent 0", async () => {
  const tgz = tarball([["me-r-abc/big.jsonl", "x".repeat(50) + "NEEDLE\n"], ["me-r-abc/small.txt", "NEEDLE\n"]]);
  const gh = fakeGh([["GET", /^\/repos\/me\/r$/, () => ok({ default_branch: "main" })], ["GET", /\/tarball\/main$/, () => tgz]]);
  const t = makeExtraTools({ gh });
  let out = await t.grep_repo({ owner: "me", repo: "r", pattern: "NEEDLE", path_regex: "big", max_file_bytes: 20 });
  assert.deepEqual([out.match_count, out.skipped_large], [0, 1]);
  assert.match(out.hint, /^1 file\(s\) bigger than max_file_bytes \(20 bytes\) were NOT searched - so 0 matches does not mean the text is absent; pass a larger max_file_bytes/);
  out = await t.grep_repo({ owner: "me", repo: "r", pattern: "NEEDLE", max_file_bytes: 20 });
  assert.equal(out.match_count, 1);
  assert.match(out.hint, /^1 file\(s\) .* NOT searched; pass a larger/, "with matches the hint stays, without the 0-matches warning");
  out = await t.grep_repo({ owner: "me", repo: "r", pattern: "NEEDLE" });
  assert.deepEqual([out.match_count, out.hint], [2, undefined], "no hint when nothing was skipped");
});

test("grep_repo: 0 matches for a regex-looking plain pattern -> regex_hint (bug hunt 2026-12-10)", async () => {
  const tgz = tarball([["me-r-abc/a.js", "const errorLogOn = 1;\n"]]);
  const gh = fakeGh([["GET", /^\/repos\/me\/r$/, () => ok({ default_branch: "main" })], ["GET", /\/tarball\/main$/, () => tgz]]);
  const t = makeExtraTools({ gh });
  let out = await t.grep_repo({ owner: "me", repo: "r", pattern: "errorlog|errorLog" });
  assert.equal(out.match_count, 0);
  assert.match(out.regex_hint, /has "\|"\) but regex is false.*pass regex: true$/);
  out = await t.grep_repo({ owner: "me", repo: "r", pattern: "errorlog|errorLog", regex: true });
  assert.deepEqual([out.match_count, out.regex_hint], [1, undefined], "regex on: matches, no hint");
  out = await t.grep_repo({ owner: "me", repo: "r", pattern: "^const" });
  assert.match(out.regex_hint, /has "\^"/);
  out = await t.grep_repo({ owner: "me", repo: "r", pattern: "nothing here" });
  assert.equal(out.regex_hint, undefined, "plain words: no hint");
  out = await t.grep_repo({ owner: "me", repo: "r", pattern: "errorLogOn" });
  assert.equal(out.regex_hint, undefined, "a match: no hint");
  // live 2026-12-10: "actions_cleanup\(" searched the backslash too -> 0, and no hint
  out = await t.grep_repo({ owner: "me", repo: "r", pattern: "errorLogOn\\ =" });
  assert.equal(out.regex_hint, undefined, "backslash + space is not punctuation: no hint");
  out = await t.grep_repo({ owner: "me", repo: "r", pattern: "errorLogOn\\(" });
  assert.match(out.regex_hint, /^pattern has "\\\(": plain text needs no escaping, so the backslash was searched too - drop it, or pass regex: true$/);
  out = await t.grep_repo({ owner: "me", repo: "r", pattern: "a\\.js" });
  assert.match(out.regex_hint, /has "\\\.": plain text needs no escaping/);
  out = await t.grep_repo({ owner: "me", repo: "r", pattern: "x\\d" });
  assert.match(out.regex_hint, /looks like a regular expression/, "\\d keeps the regex wording");
});

test("grep_repo: path_regex that lets no file through -> path_note (bug hunt 2026-12-10)", async () => {
  const tgz = tarball([["me-r-abc/a.js", "const x = 1;\n"]]);
  const gh = fakeGh([["GET", /^\/repos\/me\/r$/, () => ok({ default_branch: "main" })], ["GET", /\/tarball\/main$/, () => tgz]]);
  const t = makeExtraTools({ gh });
  let out = await t.grep_repo({ owner: "me", repo: "r", pattern: "x", path_regex: "\\.zzz$" });
  assert.equal(out.files_scanned, 0);
  assert.match(out.path_note, /^no file path matched path_regex "\\\.zzz\$", so nothing was searched/);
  out = await t.grep_repo({ owner: "me", repo: "r", pattern: "x", path_regex: "\\.js$" });
  assert.deepEqual([out.files_scanned, out.path_note], [1, undefined]);
});

test("C1 patch_text: retry resets the regex budget spent before a ref conflict", async t => {
  const prev=process.env.REGEX_MAX_OUTPUT_BYTES;
  t.after(()=>{if(prev===undefined)delete process.env.REGEX_MAX_OUTPUT_BYTES;else process.env.REGEX_MAX_OUTPUT_BYTES=prev});
  process.env.REGEX_MAX_OUTPUT_BYTES="2";
  const cap={},routes=commitRoutes(Buffer.from("a"),cap);
  let updates=0;
  routes[0][2]=()=>ok({object:{sha:(updates?"d":"a").repeat(40)}});
  routes.find(([method])=>method==="PATCH")[2]=()=>++updates===1?ok({message:"Update is not a fast forward"},422):ok({});
  const out=await makeExtraTools({gh:fakeGh(routes)}).patch_text({
    owner:"me",repo:"r",path:"notes.md",branch:"main",message:"m",edits:[{regex:"a",new:"abc"}]
  });
  assert.equal(updates,2);
  assert.equal(out.attempts,2);
  assert.equal(cap.bytes.toString(),"abc");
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

test("patch_text: a folder is never read as text or replaced by a file", async () => {
  const gh = fakeGh([["GET", /\/contents\?ref=/, () => ok([{ name: "notes.md", type: "dir" }])], ...commitRoutes(Buffer.from("[{\"name\":\"x\"}]"), {})]);
  await assert.rejects(makeExtraTools({ gh }).patch_text({ owner: "me", repo: "r", path: "notes.md", branch: "main", message: "m", edits: [{ old: "x", new: "y" }] }), /notes\.md is a folder/);
  assert.equal(gh.calls.some((c) => c.method === "PATCH" || (c.method === "GET" && /\/contents\/notes\.md/.test(c.url))), false, "listing never read as content");
});

test("patch_text: a file missing on the first branch read (read-after-write lag) is retried once after 1.5 s", async () => {
  const file = Buffer.from("a: 1\n");
  const lagging = (misses) => {
    let n = 0;
    const lag = ["GET", /\/contents\/notes\.md\?ref=/, () => { if (n++ < misses) { const e = new Error("GitHub API 404"); e.status = 404; throw e; } return file; }];
    const cap = {};
    return { gh: fakeGh([lag, ...commitRoutes(file, cap)]), cap, reads: () => n };
  };
  const args = { owner: "me", repo: "r", path: "notes.md", branch: "main", message: "m", edits: [{ old: "a: 1", new: "a: 2" }] };
  let waits = [];
  let f = lagging(1);
  const out = await makeExtraTools({ gh: f.gh, sleep: async (ms) => { waits.push(ms); } }).patch_text(args);
  assert.equal(out.written, true);
  assert.equal(f.cap.bytes.toString(), "a: 2\n");
  assert.deepEqual(waits, [1500]);
  assert.equal(f.gh.calls.filter((c) => /\/git\/ref\/heads\/main$/.test(c.url)).length >= 2, true, "branch re-read");
  waits = []; f = lagging(5);
  await assert.rejects(makeExtraTools({ gh: f.gh, sleep: async (ms) => { waits.push(ms); } }).patch_text(args), /notes\.md not found on main; nothing written/);
  assert.deepEqual(waits, [1500], "only one retry");
  assert.equal(f.reads(), 2);
  waits = []; f = lagging(0);
  await assert.rejects(makeExtraTools({ gh: f.gh, sleep: async (ms) => { waits.push(ms); } }).patch_text({ ...args, edits: [{ old: "zzz", new: "y" }] }), /found 0 time/);
  assert.deepEqual(waits, [], "other errors are not retried");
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
function refStore(initial, { ancestors = {}, race = null, dropAfterApply = false, missing = [] } = {}) {
  const refs = { ...initial };
  const Z = "0".repeat(40);
  const isFF = (from, to) => (ancestors[to] || []).includes(from);
  const gh = fakeGh([
    ["GET", /^\/repos\/me\/r$/, () => ok({ default_branch: "main", node_id: "R_1" })],
    ["GET", /\/git\/trees\//, () => ok({ tree: [] })], // #126 workflow check: no .github anywhere
    ["GET", /\/git\/(commits|tags)\//, (u) => (missing.includes(u.split("/").pop()) || /\/git\/tags\//.test(u) ? ok({ message: "Not Found" }, 404) : ok({ sha: u.split("/").pop() }))],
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
      if (missing.includes(up.afterOid)) return ok({ data: null, errors: [{ type: "NOT_FOUND", message: "twirp error not_found: missing" }] });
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
  // all-zero sha = delete on GitHub: refused, for branches and tags, with or without force / create_if_missing
  for (const ref of ["main", "refs/heads/main", "tags/v1"]) {
    await assert.rejects(t.update_ref({ owner: "me", repo: "r", ref, sha: "0".repeat(40), force: true, create_if_missing: true }), /all zeros/);
  }
  assert.equal(gh.refs["heads/main"], B, "main untouched");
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

test("sub_issues add/remove: a 5xx is settled by reading the list (applied = done, not applied = one resend)", async () => {
  const issue = (n) => ({ number: n, id: 1000 + n, title: `t${n}`, state: "open", repository_url: "https://api.github.com/repos/me/r", html_url: `h${n}` });
  const mk = ({ applyOnFail, failTimes, method }) => {
    const kids = new Set(method === "DELETE" ? [1009] : []);
    let fails = failTimes; let sends = 0; const slept = [];
    const apply = () => { if (method === "POST") kids.add(1009); else kids.delete(1009); };
    const send = () => { sends++; if (fails > 0) { fails--; if (applyOnFail) apply(); const e = new Error("GitHub API 500: "); e.status = 500; throw e; } apply(); return ok({}); };
    const gh = fakeGh([
      ["GET", /\/issues\/\d+$/, (u) => ok(issue(Number(u.split("/").pop())))],
      ["POST", /\/sub_issues$/, send],
      ["DELETE", /\/sub_issue$/, send],
      ["GET", /\/sub_issues\?/, () => ok([...kids].map((id) => issue(id - 1000)))],
    ]);
    const t = makeExtraTools({ gh, sleep: async (ms) => { slept.push(ms); } });
    return { t, kids, sends: () => sends, slept };
  };
  const args = (action) => ({ owner: "me", repo: "r", issue_number: 3, action, sub_issue_number: 9 });
  // add: 500 but applied -> no resend
  let f = mk({ applyOnFail: true, failTimes: 1, method: "POST" });
  let out = await f.t.sub_issues(args("add"));
  assert.equal(f.sends(), 1); assert.deepEqual(f.slept, [1500]); assert.deepEqual(out.sub_issues.map((s) => s.number), [9]);
  // add: 500 not applied -> one resend
  f = mk({ applyOnFail: false, failTimes: 1, method: "POST" });
  out = await f.t.sub_issues(args("add"));
  assert.equal(f.sends(), 2); assert.deepEqual(out.sub_issues.map((s) => s.number), [9]);
  // add: 500 twice -> error surfaces, only 2 sends
  f = mk({ applyOnFail: false, failTimes: 2, method: "POST" });
  await assert.rejects(f.t.sub_issues(args("add")), /500/);
  assert.equal(f.sends(), 2);
  // remove: 500 but applied -> no resend
  f = mk({ applyOnFail: true, failTimes: 1, method: "DELETE" });
  out = await f.t.sub_issues(args("remove"));
  assert.equal(f.sends(), 1); assert.deepEqual(out.sub_issues, []);
  // remove: 500 not applied -> one resend
  f = mk({ applyOnFail: false, failTimes: 1, method: "DELETE" });
  out = await f.t.sub_issues(args("remove"));
  assert.equal(f.sends(), 2); assert.deepEqual(out.sub_issues, []);
});

test("sub_issues: a 4xx is not retried", async () => {
  let sends = 0;
  const gh = fakeGh([
    ["GET", /\/issues\/\d+$/, (u) => ok({ number: 9, id: 1009 })],
    ["POST", /\/sub_issues$/, () => { sends++; const e = new Error("GitHub API 422: already a sub-issue"); e.status = 422; throw e; }],
  ]);
  await assert.rejects(makeExtraTools({ gh, sleep: async () => {} }).sub_issues({ owner: "me", repo: "r", issue_number: 3, action: "add", sub_issue_number: 9 }), /422/);
  assert.equal(sends, 1);
});

// Fake Actions API: runs (newest first), artifacts per run, logs per run; DELETE removes them.
function actionsRepo(n, { inProgress = [], artifactsPer = 1, failOn = null, fail502 = 0, listFailStatus = 502 } = {}) {
  const runs = [];
  for (let i = n; i >= 1; i--) runs.push({ id: 1000 + i, name: "CI", status: inProgress.includes(1000 + i) ? "in_progress" : "completed", conclusion: "success", created_at: new Date(Date.UTC(2026, 9, 1) + i * 3600e3).toISOString() });
  const arts = new Map(runs.map((r) => [r.id, Array.from({ length: artifactsPer }, (_, k) => r.id * 10 + k)]));
  const logs = new Set(runs.map((r) => r.id));
  const gh = fakeGh([
    ["GET", /\/actions\/runs\?per_page=\d+&page=\d+&exclude_pull_requests=true$/, (u) => {
      const q = new URLSearchParams(u.split("?")[1]);
      const per = Number(q.get("per_page")), page = Number(q.get("page"));
      if (fail502 > 0) { fail502--; const e = new Error(`GitHub API ${listFailStatus}: failed`); e.status = listFailStatus; throw e; }
      return ok({ total_count: runs.length, workflow_runs: runs.slice((page - 1) * per, page * per) });
    }],
    ["GET", /\/actions\/runs\/\d+\/artifacts/, (u) => ok({ artifacts: (arts.get(Number(u.split("/runs/")[1].split("/")[0])) || []).map((id) => ({ id })) })],
    ["DELETE", /\/actions\/runs\/\d+\/logs$/, (u) => { const id = Number(u.split("/runs/")[1].split("/")[0]); if (!logs.delete(id)) return ok(null, 404); return ok(null, 204); }],
    ["DELETE", /\/actions\/artifacts\/\d+$/, (u) => { const id = Number(u.split("/").pop()); for (const [k, v] of arts) arts.set(k, v.filter((x) => x !== id)); return ok(null, 204); }],
    ["DELETE", /\/actions\/runs\/\d+$/, (u) => {
      const id = Number(u.split("/").pop());
      if (failOn === "403") { const e = new Error("GitHub API 403: Resource not accessible by personal access token"); e.status = 403; throw e; }
      if (failOn === "rate" ) { const e = new Error("GitHub API 403: You have exceeded a secondary rate limit"); e.status = 403; throw e; }
      const i = runs.findIndex((r) => r.id === id); if (i < 0) return ok(null, 404); runs.splice(i, 1); return ok(null, 204);
    }],
  ]);
  gh.runs = runs; gh.arts = arts; gh.logs = logs;
  return gh;
}
const noSleep = async () => {};
const del = (gh) => gh.calls.filter((c) => c.method === "DELETE");

test("actions_cleanup: a 4xx on the run list is never retried (only 5xx are)", async () => {
  for (const status of [403, 404, 422]) {
    const gh = actionsRepo(12, { fail502: 1, listFailStatus: status });
    const waits = [];
    await assert.rejects(makeExtraTools({ gh, sleep: async (ms) => { waits.push(ms); } }).actions_cleanup({ owner: "me", repo: "r", confirm: "me/r" }), new RegExp(String(status)));
    assert.deepEqual(waits, [], `${status}: no wait, no second request`);
    assert.equal(gh.calls.filter((c) => c.method === "GET").length, 1);
  }
});

test("actions_cleanup: an unknown workflow names itself and lists the real ones; no workflow -> repository wording", async () => {
  const calls = [];
  const nf = () => { const e = new Error("GitHub API 404: Not Found"); e.status = 404; return e; };
  const gh = async (m, u) => {
    calls.push(`${m} ${u}`);
    if (u.includes("/workflows/nope.yml/runs")) throw nf();
    if (u.includes("/workflows?")) return { status: 200, data: { workflows: [{ id: 7, path: ".github/workflows/ci.yml" }, { id: 8, path: ".github/workflows/x.yml" }] } };
    throw nf();
  };
  const t = makeExtraTools({ gh, sleep: noSleep });
  await assert.rejects(t.actions_cleanup({ owner: "me", repo: "r", confirm: "me/r", workflow: "nope.yml" }),
    /^Error: workflow "nope\.yml" not found in me\/r: give its file name \(e\.g\. ci\.yml\) or numeric id\. Workflows here: ci\.yml \(id 7\), x\.yml \(id 8\)\. Nothing deleted$/);
  assert.ok(!calls.some((c) => c.startsWith("DELETE")));
  await assert.rejects(t.actions_cleanup({ owner: "me", repo: "r", confirm: "me/r" }),
    /^Error: GitHub API 404: Not Found: no Actions run list for me\/r \(repository not found.*nothing deleted$/);
});

test("actions_cleanup: confirm required, dry run by default deletes nothing", async () => {
  const gh = actionsRepo(12);
  const t = makeExtraTools({ gh, sleep: noSleep });
  await assert.rejects(t.actions_cleanup({ owner: "me", repo: "r", confirm: "me/x" }), /confirm/);
  assert.equal(gh.calls.length, 0);
  const out = await t.actions_cleanup({ owner: "me", repo: "r", confirm: "me/r" });
  assert.equal(out.dry_run, true);
  assert.deepEqual(out.kept, [1012, 1011, 1010, 1009, 1008]);
  assert.equal(out.candidates, 7);
  assert.equal(out.would_delete.length, 7);
  assert.equal(del(gh).length, 0);
});

test("actions_cleanup runs: keeps the newest N and anything not completed, works in batches", async () => {
  const gh = actionsRepo(150, { inProgress: [1003] });
  const t = makeExtraTools({ gh, sleep: noSleep });
  const args = { owner: "me", repo: "r", confirm: "me/r", dry_run: false, keep_latest: 5, max_deletes: 100 };
  let out = await t.actions_cleanup(args);
  assert.equal(out.deleted_runs, 100);
  assert.equal(out.done, false);
  out = await t.actions_cleanup(args);
  assert.equal(out.done, true);
  assert.deepEqual(gh.runs.map((r) => r.id), [1150, 1149, 1148, 1147, 1146, 1003]);
  assert.deepEqual(out.skipped_not_completed, [1003]);
  assert.equal(gh.calls.filter((c) => c.url.includes("&page=3&")).length, 1, "paged (50 per page) on the first call only");
});

test("actions_cleanup logs_artifacts: run records stay, cursor continues, nothing touched twice", async () => {
  const gh = actionsRepo(10, { artifactsPer: 2 });
  const t = makeExtraTools({ gh, sleep: noSleep });
  const args = { owner: "me", repo: "r", confirm: "me/r", dry_run: false, mode: "logs_artifacts", keep_latest: 2, max_deletes: 9 };
  let out = await t.actions_cleanup(args);
  assert.equal(out.deleted_logs, 3); assert.equal(out.deleted_artifacts, 6);
  assert.equal(out.below_run_id, 1006);
  out = await t.actions_cleanup({ ...args, below_run_id: out.below_run_id });
  out = await t.actions_cleanup({ ...args, below_run_id: out.below_run_id });
  assert.equal(out.done, true);
  assert.equal(gh.runs.length, 10, "records kept");
  assert.deepEqual([...gh.logs].sort(), [1009, 1010]);
  assert.equal(gh.arts.get(1009).length, 2); assert.equal(gh.arts.get(1001).length, 0);
  const logDeletes = del(gh).filter((c) => c.url.endsWith("/logs")).map((c) => c.url);
  assert.equal(new Set(logDeletes).size, logDeletes.length, "each run's logs deleted once");
});

test("actions_cleanup: missing permission stops with a clear message; rate limit stops gracefully", async () => {
  await assert.rejects(makeExtraTools({ gh: actionsRepo(8, { failOn: "403" }), sleep: noSleep }).actions_cleanup({ owner: "me", repo: "r", confirm: "me/r", dry_run: false }), /Actions: write/);
  const out = await makeExtraTools({ gh: actionsRepo(8, { failOn: "rate" }), sleep: noSleep }).actions_cleanup({ owner: "me", repo: "r", confirm: "me/r", dry_run: false });
  assert.match(out.stopped, /rate limit/);
  assert.equal(out.done, false);
  await assert.rejects(makeExtraTools({ gh: actionsRepo(1), sleep: noSleep }).actions_cleanup({ owner: "other", repo: "r", confirm: "other/r" }), /not allowed/);
});

test("actions_cleanup spaces its delete calls", async () => {
  const waits = [];
  await makeExtraTools({ gh: actionsRepo(8), sleep: async (ms) => { waits.push(ms); } }).actions_cleanup({ owner: "me", repo: "r", confirm: "me/r", dry_run: false, keep_latest: 5 });
  assert.deepEqual(waits, [600, 600]);
});

test("actions_cleanup: a 502 while listing is retried; a lasting one is reported", async () => {
  const waits = [];
  const out = await makeExtraTools({ gh: actionsRepo(8, { fail502: 2 }), sleep: async (ms) => { waits.push(ms); } }).actions_cleanup({ owner: "me", repo: "r", confirm: "me/r" });
  assert.equal(out.candidates, 3);
  assert.deepEqual(waits, [2000, 4000]);
  await assert.rejects(makeExtraTools({ gh: actionsRepo(8, { fail502: 3 }), sleep: noSleep }).actions_cleanup({ owner: "me", repo: "r", confirm: "me/r" }), /502/);
});

test("actions_cleanup: short pages (holes after deletions) are not taken as the end of the list", async () => {
  const gh = actionsRepo(120);
  // GitHub after deletions: every page comes back with holes, total_count still counts all runs.
  const route = (url) => {
    const q = new URLSearchParams(url.split("?")[1]);
    const per = Number(q.get("per_page")), page = Number(q.get("page"));
    return ok({ total_count: gh.runs.length, workflow_runs: gh.runs.slice((page - 1) * per, page * per).filter((_, i) => i % 5 !== 4) });
  };
  const wrapped = async (m, url, b, o) => (m === "GET" && url.includes("/actions/runs?") ? route(url) : gh(m, url, b, o));
  const out = await makeExtraTools({ gh: wrapped, sleep: noSleep }).actions_cleanup({ owner: "me", repo: "r", confirm: "me/r" });
  assert.equal(out.total_runs, 96, "4 of every 5 runs seen on all 3 pages, not just page 1");
});

test("actions_cleanup: a batch stops at its time budget and says done: false", async () => {
  const gh = actionsRepo(20);
  const slow = async (m, url, b, o) => { if (m === "DELETE") await new Promise((r) => setTimeout(r, 30)); return gh(m, url, b, o); };
  const out = await makeExtraTools({ gh: slow, sleep: noSleep }).actions_cleanup({ owner: "me", repo: "r", confirm: "me/r", dry_run: false, keep_latest: 0, time_budget_ms: 5000 });
  assert.equal(out.done, true);
  const t0 = Date.now();
  const gh2 = actionsRepo(400);
  const slow2 = async (m, url, b, o) => { if (m === "DELETE") await new Promise((r) => setTimeout(r, 120)); return gh2(m, url, b, o); };
  const out2 = await makeExtraTools({ gh: slow2, sleep: noSleep }).actions_cleanup({ owner: "me", repo: "r", confirm: "me/r", dry_run: false, keep_latest: 0, max_deletes: 150, time_budget_ms: 5000 });
  assert.equal(out2.done, false);
  assert.ok(out2.deleted_runs > 0 && out2.deleted_runs < 150, String(out2.deleted_runs));
  assert.ok(Date.now() - t0 < 8000);
});

test("delete_repository waits while GitHub is still creating a new fork, then deletes it", async () => {
  let n = 0;
  const waits = [];
  const gh = fakeGh([
    ["GET", /\/repos\/me\/fresh$/, () => ok({ full_name: "me/fresh", private: false, size: 1, default_branch: "main" })],
    ["DELETE", /\/repos\/me\/fresh$/, () => { if (n++ < 2) { const e = new Error("GitHub API 403: Repository cannot be deleted until it is done being created on disk."); e.status = 403; throw e; } return ok(null, 204); }],
  ]);
  const out = await makeExtraTools({ gh, sleep: async (ms) => { waits.push(ms); } }).delete_repository({ owner: "me", repo: "fresh", confirm: "me/fresh" });
  assert.equal(out.deleted, true);
  assert.equal(n, 3);
  assert.deepEqual(waits, [3000, 5000]);
});

test("delete_repository: a permission 403 is not retried and keeps its hint", async () => {
  let n = 0;
  const gh = fakeGh([
    ["GET", /\/repos\/me\/locked$/, () => ok({ full_name: "me/locked", private: true, size: 1, default_branch: "main" })],
    ["DELETE", /\/repos\/me\/locked$/, () => { n++; const e = new Error("GitHub API 403: Must have admin rights to Repository."); e.status = 403; throw e; }],
  ]);
  await assert.rejects(makeExtraTools({ gh, sleep: async () => {} }).delete_repository({ owner: "me", repo: "locked", confirm: "me/locked" }), /Administration write/);
  assert.equal(n, 1);
});

test("delete_repository gives up after about a minute of 'being created'", async () => {
  let n = 0;
  const gh = fakeGh([
    ["GET", /\/repos\/me\/slow$/, () => ok({ full_name: "me/slow", private: false, size: 1, default_branch: "main" })],
    ["DELETE", /\/repos\/me\/slow$/, () => { n++; const e = new Error("GitHub API 403: Repository cannot be deleted until it is done being created on disk."); e.status = 403; throw e; }],
  ]);
  await assert.rejects(makeExtraTools({ gh, sleep: async () => {} }).delete_repository({ owner: "me", repo: "slow", confirm: "me/slow" }), /still creating/);
  assert.equal(n, 7);
});

test("#275 update_ref names a commit that is not in the repository (GitHub only says 'twirp error not_found: missing')", async () => {
  const D = "d".repeat(40);
  const gh = refStore({ "heads/main": A }, { missing: [D], ancestors: { [D]: [A] } });
  const t = makeExtraTools({ gh });
  await assert.rejects(t.update_ref({ owner: "me", repo: "r", ref: "new", sha: D, create_if_missing: true }),
    /^Error: commit d{40} does not exist in me\/r .*list_commits.*nothing changed$/);
  await assert.rejects(t.update_ref({ owner: "me", repo: "r", ref: "main", sha: D }), /commit d{40} does not exist in me\/r/);
  assert.equal(gh.refs["heads/main"], A);
  assert.equal("heads/new" in gh.refs, false);
});

// Bug hunt 2026-12-13: caller regexes run with a time limit (safe-regex.mjs). A runaway pattern used to freeze the
// whole runner - every connection - while it ran.
import { regexRunner, setRegexBudget } from "../safe-regex.mjs";
import { searchLog } from "../ci-tools.mjs";
const RUNAWAY = "(a+)+$";
const EVIL = "a".repeat(40) + "!";

test("safe-regex: normal patterns answer as before; a runaway one is stopped with a clear message", async () => {
  const rx = regexRunner(5000);
  assert.deepStrictEqual(await rx.lines(/o+/, ["foo", "bar", "zoo"]), [{ i: 0, at: 1, len: 2 }, { i: 2, at: 1, len: 2 }]);
  assert.equal(await rx.test(/^a\//, "a/b"), true);
  const g = /x/g;
  assert.equal(await rx.test(g, "x"), true, "a g flag does not carry lastIndex between calls");
  assert.equal(await rx.test(g, "x"), true);
  assert.equal((await rx.lines(g, ["x", "x", "y"])).length, 2, "nor between lines");
  assert.equal(await rx.replace(/(b)/, "abc", "[$1]"), "a[b]c");
  const t0 = Date.now();
  await assert.rejects(() => regexRunner(150).lines(new RegExp(RUNAWAY), [EVIL]), /ran for more than 0.15 s.*simplify the pattern/);
  assert.ok(Date.now() - t0 < 3000, `stopped quickly (${Date.now() - t0} ms)`);
  assert.deepStrictEqual(await regexRunner(5000).lines(/a/, ["a"]), [{ i: 0, at: 0, len: 1 }], "works again afterwards");
});

test("grep_repo + search_job_log: a runaway pattern fails fast instead of freezing the runner", async () => {
  setRegexBudget(150);
  try {
    const tgz = tarball([["me-r-abc/" + "a".repeat(40) + "!", EVIL + "\n"]]);
    const gh = fakeGh([["GET", /^\/repos\/me\/r$/, () => ok({ default_branch: "main" })], ["GET", /\/tarball\/main$/, () => tgz]]);
    const t = makeExtraTools({ gh });
    await assert.rejects(t.grep_repo({ owner: "me", repo: "r", pattern: RUNAWAY, regex: true }), /ran for more than/);
    await assert.rejects(t.grep_repo({ owner: "me", repo: "r", pattern: "a", path_regex: RUNAWAY }), /ran for more than/);
    await assert.rejects(() => searchLog("ok\n" + EVIL + "\n", { pattern: RUNAWAY }), /ran for more than/);
    // and ordinary searches still work under the same short budget
    assert.equal((await t.grep_repo({ owner: "me", repo: "r", pattern: "a+!", regex: true })).match_count, 1);
    const r = await searchLog("x\nerr 1\ny\nerr 2\n", { pattern: "^err", max_matches: 1, context: 0 });
    assert.deepEqual([r.matches, r.next_offset], [1, 4], "max_matches still stops at the next hit");
  } finally { setRegexBudget(); }
});

test("grep_repo: leading (?i) / (?s) inline flags work in pattern and path_regex (live 2026-12-15: 'Invalid group')", async () => {
  const tgz = tarball([["me-r-abc/src/App.GO", "Encrypt by DEFAULT\n"], ["me-r-abc/b.txt", "encrypt by default\n"]]);
  const gh = fakeGh([["GET", /^\/repos\/me\/r$/, () => ok({ default_branch: "main" })], ["GET", /\/tarball\/main$/, () => tgz]]);
  const t = makeExtraTools({ gh });
  let out = await t.grep_repo({ owner: "me", repo: "r", pattern: "(?i)encrypt.{0,20}(default|preference|setting)", regex: true });
  assert.equal(out.match_count, 2);
  out = await t.grep_repo({ owner: "me", repo: "r", pattern: "encrypt", regex: true, ignore_case: true, path_regex: "(?i)\\.go$" });
  assert.deepEqual(out.matches.map((m) => m.path), ["src/App.GO"]);
  await assert.rejects(t.grep_repo({ owner: "me", repo: "r", pattern: "a(?i)b", regex: true }), /Invalid group/, "only a LEADING group is converted");
});
