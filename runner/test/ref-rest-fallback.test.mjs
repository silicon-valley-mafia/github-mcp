import test from "node:test";
import assert from "node:assert/strict";
import { makeExtraTools, GQL_FLAKE } from "../extra-tools.mjs";

process.env.ALLOWED_OWNERS = "me";
const A = "a".repeat(40), B = "b".repeat(40), C = "c".repeat(40);

// GraphQL updateRefs always fails with GitHub's generic server error; REST refs work (fast-forward rules via ancestors).
function world(initial, { ancestors = {}, restDown = false, beforePatch = null } = {}) {
  const refs = { ...initial };
  const calls = [];
  const isFF = (from, to) => (ancestors[to] || []).includes(from);
  const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
  const gh = async (method, url, body, opts = {}) => {
    calls.push({ method, url, body });
    if (method === "GET" && /^\/repos\/me\/r$/.test(url)) return { status: 200, data: { default_branch: "main", node_id: "R_1" } };
    if (method === "GET" && /\/git\/trees\//.test(url)) return { status: 200, data: { tree: [] } };
    if (method === "GET" && /\/git\/(commits|tags)\//.test(url)) {
      if (/\/git\/tags\//.test(url)) return (opts.allow || []).includes(404) ? { status: 404, data: {} } : fail(404, "Not Found");
      return { status: 200, data: { sha: url.split("/").pop() } };
    }
    if (method === "GET" && /\/git\/ref\//.test(url)) {
      const name = decodeURIComponent(url.split("/git/ref/")[1]);
      if (name in refs) return { status: 200, data: { object: { sha: refs[name] } } };
      return (opts.allow || []).includes(404) ? { status: 404, data: {} } : fail(404, "Not Found");
    }
    if (method === "POST" && url === "/graphql") return { status: 200, data: { data: null, errors: [{ message: "Something went wrong while executing your query on 2026-12-10T17:11:58Z." }] } };
    if (restDown) fail(500, "GitHub API 500");
    if (method === "POST" && /\/git\/refs$/.test(url)) {
      const name = body.ref.replace(/^refs\//, "");
      if (name in refs) fail(422, "Reference already exists");
      refs[name] = body.sha; return { status: 201, data: {} };
    }
    if (method === "PATCH" && /\/git\/refs\//.test(url)) {
      const name = decodeURIComponent(url.split("/git/refs/")[1]);
      if (beforePatch) beforePatch(refs, name);
      if (!body.force && !isFF(refs[name], body.sha)) fail(422, "Update is not a fast forward");
      refs[name] = body.sha; return { status: 200, data: {} };
    }
    fail(404, `unexpected ${method} ${url}`);
  };
  return { gh, refs, calls };
}
const rest = (w) => w.calls.filter((c) => c.method === "POST" && c.url !== "/graphql" || c.method === "PATCH");

test("GQL_FLAKE matches GitHub's generic server errors only", () => {
  assert.ok(GQL_FLAKE.test("Something went wrong while executing your query"));
  assert.ok(GQL_FLAKE.test("GitHub API 502: bad gateway"));
  assert.ok(!GQL_FLAKE.test("rejecting non-fast forward update"));
  assert.ok(!GQL_FLAKE.test("twirp error not_found: missing"));
});

test("create: GraphQL server error -> created through REST, create-only", async () => {
  const w = world({ "heads/main": A });
  const out = await makeExtraTools({ gh: w.gh }).update_ref({ owner: "me", repo: "r", ref: "feat/x", sha: A, create_if_missing: true });
  assert.equal(out.created, true);
  assert.equal(out.via, "rest");
  assert.match(out.note, /REST/);
  assert.equal(w.refs["heads/feat/x"], A);
  assert.equal(rest(w)[0].method, "POST");
});

test("move: GraphQL server error -> fast-forward through REST (force:false)", async () => {
  const w = world({ "heads/main": A }, { ancestors: { [B]: [A] } });
  const out = await makeExtraTools({ gh: w.gh }).update_ref({ owner: "me", repo: "r", ref: "main", sha: B });
  assert.equal(out.updated, true);
  assert.equal(out.via, "rest");
  assert.match(out.note, /no compare-and-swap/);
  assert.equal(out.old_sha, A);
  assert.equal(w.refs["heads/main"], B);
  const p = rest(w)[0];
  assert.equal(p.method, "PATCH");
  assert.equal(p.body.force, false);
});

// agent review 2026-12-13: someone pushes B between update_ref's re-read (A) and the REST PATCH; C builds on B, so a
// fast-forward PATCH would succeed although the caller said expected_sha A. With expected_sha REST must not be used.
test("move with expected_sha: GraphQL server error -> no REST fallback (no compare-and-swap); a push in between is kept", async () => {
  const w = world({ "heads/main": A }, { ancestors: { [B]: [A], [C]: [A, B] }, beforePatch: (refs, n) => { refs[n] = B; } });
  await assert.rejects(makeExtraTools({ gh: w.gh }).update_ref({ owner: "me", repo: "r", ref: "main", sha: C, expected_sha: A }), /REST fallback was not used.*expected_sha/);
  assert.equal(rest(w).length, 0);
  assert.equal(w.refs["heads/main"], A);
});

test("move: a non-fast-forward is still refused through REST; nothing changed", async () => {
  const w = world({ "heads/main": A }, { ancestors: {} });
  await assert.rejects(makeExtraTools({ gh: w.gh }).update_ref({ owner: "me", repo: "r", ref: "main", sha: C }), /^Error: GitHub refused to move refs\/heads\/main/);
  assert.equal(w.refs["heads/main"], A);
});

test("force moves never fall back to REST", async () => {
  const w = world({ "heads/main": A });
  await assert.rejects(makeExtraTools({ gh: w.gh }).update_ref({ owner: "me", repo: "r", ref: "main", sha: C, force: true }), /refused to move/);
  assert.equal(rest(w).length, 0);
  assert.equal(w.refs["heads/main"], A);
});

test("REST down too -> the original GitHub error, nothing changed", async () => {
  const w = world({ "heads/main": A }, { restDown: true });
  await assert.rejects(makeExtraTools({ gh: w.gh }).update_ref({ owner: "me", repo: "r", ref: "feat/y", sha: A, create_if_missing: true }), /refused to create refs\/heads\/feat\/y: Something went wrong/);
  assert.equal("heads/feat/y" in w.refs, false);
});
