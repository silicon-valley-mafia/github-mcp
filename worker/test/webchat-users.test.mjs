// Owner 2026-12-09 17:19 IST: add / edit / remove web chat users (and their agents) from the admin page.
// webchat-users.js talks to the web chat Worker's POST /people with the stored (encrypted) web chat owner code.
import test from "node:test";
import assert from "node:assert/strict";
import { webchatAdmin, webchatTarget, forwardBody, callPeople, WEBCHAT_KV, WEBCHAT_SECTION_HTML, WEBCHAT_SECTION_JS } from "../src/webchat-users.js";

const RUNNER_KEY = "runner-key-xxxxxxxxxxxxxxxx";
const OWNER = "owner-code-1234";
function kv() {
  const m = new Map();
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
// A fake web chat Worker: owner code only, like agent-webchat peopleadmin.js.
function fakeWebchat(seen) {
  return async (url, init) => {
    const body = JSON.parse(init.body);
    seen.push({ url: String(url), headers: init.headers, body });
    const code = init.headers["x-access-code"];
    if (code !== OWNER) {
      const user = code === "user-code-5678";
      return Response.json({ error: user ? "owner_only" : "bad_access_code" }, { status: user ? 403 : 401 });
    }
    if (body.op === "list") return Response.json({ people: [{ slug: "abhinav", name: "Abhinav", agents: ["fyp"] }], secretPeople: [], agents: [{ id: "fyp", name: "FYP" }], roles: ["user", "readOnly"] });
    if (body.op === "save") {
      if (!body.person.name) return Response.json({ error: "name_required" }, { status: 400 });
      const fresh = !body.slug || body.newCode;
      return Response.json({ ok: true, slug: "x", commit: "abcdef1234", ...(fresh ? { code: "aaaa-bbbb-cccc-dddd" } : {}) });
    }
    if (body.op === "remove") return Response.json({ ok: true, slug: body.slug, commit: "1234567" });
    return Response.json({ error: "bad_op" }, { status: 400 });
  };
}
const envUrl = (extra = {}) => ({ RUNNER_KEY, STATE: kv(), WEBCHAT_URL: "https://chat.example.workers.dev/", WEBCHAT_ORIGIN: "https://me.github.io", WEBCHAT_PAGE: "https://me.github.io/agent-webchat/", ...extra });

test("target: binding first, then a plain https URL, else not set up", () => {
  assert.equal(webchatTarget({}), null);
  assert.equal(webchatTarget({ WEBCHAT_URL: "http://insecure.example" }), null);
  assert.deepEqual(webchatTarget({ WEBCHAT_URL: "https://a.example/" }), { via: "url", base: "https://a.example" });
  assert.equal(webchatTarget({ WEBCHAT: { fetch() {} }, WEBCHAT_URL: "https://a.example" }).via, "binding");
});

test("status before any setup says not configured, not linked", async () => {
  const r = await webchatAdmin({ RUNNER_KEY, STATE: kv() }, { op: "status" });
  assert.deepEqual([r.configured, r.linked, r.http], [false, false, 200]);
  const l = await webchatAdmin({ RUNNER_KEY, STATE: kv() }, { op: "list" });
  assert.equal(l.error, "webchat_not_configured");
});

test("link: only a code the web chat accepts as OWNER is stored, encrypted (never in clear text)", async () => {
  const seen = [];
  const env = envUrl();
  const bad = await webchatAdmin(env, { op: "link", code: "user-code-5678" }, { fetchImpl: fakeWebchat(seen) });
  assert.equal(bad.error, "owner_only");
  assert.equal(bad.http, 403);
  assert.equal(env.STATE.m.has(WEBCHAT_KV), false);
  const ok = await webchatAdmin(env, { op: "link", code: OWNER }, { fetchImpl: fakeWebchat(seen) });
  assert.equal(ok.ok, true);
  assert.equal(ok.people.length, 1);
  const stored = env.STATE.m.get(WEBCHAT_KV);
  assert.ok(stored && !stored.includes(OWNER), "the owner code is not stored in clear text");
  assert.equal(seen[1].url, "https://chat.example.workers.dev/people");
  assert.equal(seen[1].headers.origin, "https://me.github.io");
  const st = await webchatAdmin(env, { op: "status" });
  assert.deepEqual([st.configured, st.linked, st.via, st.page], [true, true, "url", "https://me.github.io/agent-webchat/"]);
  assert.ok(!JSON.stringify(st).includes(OWNER), "status never returns the code");
});

test("list / save / remove go through with the stored code; new codes are passed through once", async () => {
  const seen = [];
  const env = envUrl();
  const f = { fetchImpl: fakeWebchat(seen) };
  assert.equal((await webchatAdmin(env, { op: "list" }, f)).error, "not_linked");
  await webchatAdmin(env, { op: "link", code: OWNER }, f);
  const l = await webchatAdmin(env, { op: "list" }, f);
  assert.deepEqual(l.agents, [{ id: "fyp", name: "FYP" }]);
  const add = await webchatAdmin(env, { op: "save", person: { name: "Harshay", agents: ["fyp"] }, evil: 1 }, f);
  assert.equal(add.code, "aaaa-bbbb-cccc-dddd");
  assert.equal(add.http, 200);
  assert.deepEqual(seen.at(-1).body, { op: "save", person: { name: "Harshay", agents: ["fyp"] } }, "only known fields are forwarded");
  const edit = await webchatAdmin(env, { op: "save", slug: "harshay", person: { name: "Harshay", agents: ["*"] } }, f);
  assert.equal(edit.code, undefined);
  const nc = await webchatAdmin(env, { op: "save", slug: "harshay", newCode: true, person: { name: "Harshay", agents: ["*"] } }, f);
  assert.equal(nc.code, "aaaa-bbbb-cccc-dddd");
  const rm = await webchatAdmin(env, { op: "remove", slug: "harshay" }, f);
  assert.deepEqual([rm.ok, rm.slug, rm.http], [true, "harshay", 200]);
  const er = await webchatAdmin(env, { op: "save", person: {} }, f);
  assert.deepEqual([er.error, er.http], ["name_required", 400]);
  assert.equal((await webchatAdmin(env, { op: "nope" }, f)).error, "bad_op");
});

test("a changed owner code gives a clear connect-again error; unlink forgets the code", async () => {
  const env = envUrl();
  await webchatAdmin(env, { op: "link", code: OWNER }, { fetchImpl: fakeWebchat([]) });
  const rejecting = async () => Response.json({ error: "bad_access_code" }, { status: 401 });
  const r = await webchatAdmin(env, { op: "list" }, { fetchImpl: rejecting });
  assert.equal(r.error, "stored_code_rejected");
  assert.equal((await webchatAdmin(env, { op: "unlink" })).ok, true);
  assert.equal((await webchatAdmin(env, { op: "status" })).linked, false);
});

test("a stored code that cannot be decrypted (RUNNER_KEY changed) asks to connect again", async () => {
  const env = envUrl();
  await webchatAdmin(env, { op: "link", code: OWNER }, { fetchImpl: fakeWebchat([]) });
  env.RUNNER_KEY = "another-runner-key-yyyyyyyyyy";
  const r = await webchatAdmin(env, { op: "list" }, { fetchImpl: fakeWebchat([]) });
  assert.equal(r.error, "not_linked");
});

test("service binding is used when present; an unreachable web chat is reported", async () => {
  const seen = [];
  const env = { RUNNER_KEY, STATE: kv(), WEBCHAT: { fetch: fakeWebchat(seen) } };
  const ok = await webchatAdmin(env, { op: "link", code: OWNER }, { fetchImpl: () => { throw new Error("must not use global fetch"); } });
  assert.equal(ok.ok, true);
  assert.equal(seen[0].url, "https://webchat.internal/people");
  const down = await callPeople(envUrl(), OWNER, { op: "list" }, async () => { throw new Error("down"); });
  assert.equal(down.error, "webchat_unreachable");
});

test("addresses can be saved on the page; a deploy-time variable wins; bad addresses are refused", async () => {
  const env = { RUNNER_KEY, STATE: kv() };
  const bad = await webchatAdmin(env, { op: "config", url: "http://x.example" });
  assert.equal(bad.error, "bad_url");
  const bad2 = await webchatAdmin(env, { op: "config", url: "https://x.example/people" });
  assert.equal(bad2.error, "bad_url", "no path on the Worker address");
  const st = await webchatAdmin(env, { op: "config", url: "https://chat.example.workers.dev/", origin: "https://me.github.io", page: "https://me.github.io/agent-webchat/" });
  assert.deepEqual([st.configured, st.via, st.settings.url, st.settings.from.url], [true, "url", "https://chat.example.workers.dev", "page"]);
  const seen = [];
  const ok = await webchatAdmin(env, { op: "link", code: OWNER }, { fetchImpl: fakeWebchat(seen) });
  assert.equal(ok.ok, true);
  assert.equal(seen[0].url, "https://chat.example.workers.dev/people");
  assert.equal(seen[0].headers.origin, "https://me.github.io");
  const dep = await webchatAdmin({ ...env, WEBCHAT_URL: "https://deployed.example" }, { op: "status" });
  assert.deepEqual([dep.settings.url, dep.settings.from.url, dep.settings.from.origin], ["https://deployed.example", "deploy", "page"]);
});

test("forwardBody keeps only the known fields", () => {
  assert.equal(forwardBody({ op: "x" }), null);
  assert.deepEqual(forwardBody({ op: "remove", slug: "a", extra: 1 }), { op: "remove", slug: "a" });
  assert.deepEqual(forwardBody({ op: "save", person: [1], newCode: "yes" }), { op: "save", person: {} });
});

test("page section: pick-or-type agents, code shown once with copy buttons, no inline style attributes (CSP)", () => {
  for (const id of ["wcag", "wcagt", "wcdef", "wcsave", "wcnew", "wcgo", "wcunlink"]) assert.ok(WEBCHAT_SECTION_HTML.includes("id=\"" + id + "\""), id);
  assert.ok(!/style=/.test(WEBCHAT_SECTION_HTML), "no style= attributes (the admin CSP blocks them)");
  assert.ok(!WEBCHAT_SECTION_JS.includes("</script"));
  assert.ok(WEBCHAT_SECTION_JS.includes("Copy invite text"));
  assert.doesNotThrow(() => new Function("$", "api", "esc", "document", "navigator", WEBCHAT_SECTION_JS));
});
