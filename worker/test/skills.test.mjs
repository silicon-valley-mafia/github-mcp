// F4 skills extension: catalog conformance (SEP-2640) + the Worker wiring (both protocol eras, SKILLS=off).
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import worker, { _resetMemory } from "../src/index.js";
import { _resetRate } from "../src/profiles.js";
import { SKILLS_EXT, skillCatalog, listSkills, getSkill, readSkillResource, SKILL_NAMES } from "../src/skills.js";

const KEY = "client-key-aaaaaaaaaaaaaaaa";
const V = "2026-07-28";
function kv(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, JSON.stringify(v)]));
  return { async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
function setup(extra = {}) {
  _resetMemory(); _resetRate();
  return { MCP_KEY: KEY, RUNNER_KEY: "runner-key-xxxxxxxxxxxx", GH_REPO: "o/github-mcp", MCP_GH_PAT: "pat", PROFILES: "off", ...extra,
    STATE: kv({ tools: { hash: "h", tools: [{ name: "read_file_any_size" }], at: 1 }, runner: { url: "https://t.trycloudflare.com", run_id: "1", at: Date.now() } }) };
}
let forwarded = 0;
globalThis.fetch = async () => { forwarded++; return new Response("{}", { status: 500 }); }; // the skills path never reaches the runner
const ctx = { waitUntil() {} };
let nextId = 1;
async function legacy(env, method, params = {}) {
  const r = await worker.fetch(new Request("https://w.example/mcp", { method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${KEY}`, "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }) }), env, ctx);
  return r.json();
}
async function modern(env, method, params = {}) {
  const meta = { "io.modelcontextprotocol/protocolVersion": V, "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" } };
  const nm = method === "resources/read" ? params.uri : undefined;
  const r = await worker.fetch(new Request("https://w.example/mcp", { method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${KEY}`, "mcp-protocol-version": V, "mcp-method": method, ...(nm ? { "mcp-name": nm } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params: { ...params, _meta: meta } }) }), env, ctx);
  return { status: r.status, body: await r.json() };
}
const NAME_RE = /^[a-z0-9](?:[a-z0-9]|-(?!-)){0,62}[a-z0-9]$/; // Agent Skills: lower case, digits, single hyphens, <= 64

test("catalog conforms: names, URIs, frontmatter = SKILL.md YAML, digest + size of the exact bytes, limits", async () => {
  const cat = await skillCatalog();
  assert.equal(cat.length, 4);
  assert.deepEqual(cat.map((s) => s.frontmatter.name), SKILL_NAMES);
  for (const s of cat) {
    const name = s.frontmatter.name;
    assert.match(name, NAME_RE);
    assert.equal(s.uri, `skill://github-mcp/${name}/SKILL.md`, "final skill-path segment = name");
    assert.ok(s.frontmatter.description.length > 20 && s.frontmatter.description.length <= 1024);
    assert.equal(s.resources.length, 1);
    assert.equal(s.resources[0].uri, s.uri, "manifest lists SKILL.md itself");
    const text = s.files.get(s.uri).text;
    const bytes = Buffer.from(text, "utf8");
    assert.equal(s.resources[0].size, bytes.length);
    assert.equal(s.resources[0].digest, "sha256:" + createHash("sha256").update(bytes).digest("hex"));
    assert.match(s.resources[0].digest, /^sha256:[0-9a-f]{64}$/);
    // frontmatter block parses back to the entry's frontmatter (values are JSON strings = YAML double-quoted scalars)
    const fm = /^---\n([\s\S]*?)\n---\n/.exec(text)[1];
    const parsed = Object.fromEntries(fm.split("\n").map((l) => { const i = l.indexOf(": "); return [l.slice(0, i), JSON.parse(l.slice(i + 2))]; }));
    assert.deepEqual(parsed, s.frontmatter);
    assert.ok(bytes.length < 16 * 1024 * 1024);
    assert.ok(!/silicon-valley-mafia|deepesh/i.test(text), "generic content (forks serve the same skills)");
  }
});

test("module: list / get / read; bad cursor and unknown URIs are -32602", async () => {
  const l = (await listSkills({})).result;
  assert.equal(l.skills.length, 4);
  assert.equal(l.ttlMs, 300000);
  assert.equal(l.cacheScope, "public");
  assert.equal((await listSkills({ cursor: "x" })).error.code, -32602);
  const u = l.skills[0].uri;
  assert.deepEqual((await getSkill({ uri: u })).result.skill, l.skills[0]);
  assert.equal((await getSkill({ uri: "skill://github-mcp/nope/SKILL.md" })).error.code, -32602);
  assert.equal((await getSkill({})).error.code, -32602);
  assert.match((await readSkillResource(u)).result.contents[0].text, /^---\nname: /);
  assert.equal((await readSkillResource("skill://github-mcp/nope/SKILL.md")).error.code, -32602);
});

test("modern: discover declares the extension (+ resources); skills/list, skills/get, resources/read of skill:// without the runner", async () => {
  const env = setup();
  forwarded = 0;
  let r = await modern(env, "server/discover");
  const caps = r.body.result.capabilities;
  assert.deepEqual(caps.extensions[SKILLS_EXT], {});
  assert.ok(caps.resources);
  r = await modern(env, "skills/list");
  assert.equal(r.status, 200);
  const res = r.body.result;
  assert.equal(res.resultType, "complete");
  assert.equal(res.skills.length, 4);
  assert.equal(res.ttlMs, 300000);
  assert.equal(res.cacheScope, "public");
  const first = res.skills[0];
  r = await modern(env, "skills/get", { uri: first.uri });
  assert.deepEqual(r.body.result.skill, first);
  assert.equal(r.body.result.resultType, "complete");
  r = await modern(env, "skills/get", { uri: "skill://x/y/SKILL.md" });
  assert.equal(r.body.error.code, -32602);
  r = await modern(env, "resources/read", { uri: first.uri });
  const c = r.body.result.contents[0];
  assert.equal(c.mimeType, "text/markdown");
  const b = Buffer.from(c.text, "utf8");
  assert.equal(b.length, first.resources[0].size);
  assert.equal("sha256:" + createHash("sha256").update(b).digest("hex"), first.resources[0].digest, "bytes served = bytes digested");
  r = await modern(env, "resources/list");
  assert.ok(r.body.result.resources.some((x) => x.uri === first.uri && x.name === first.frontmatter.name && x.description === first.frontmatter.description));
  assert.equal(forwarded, 0, "nothing went to the runner");
});

test("legacy: initialize advertises the extension; skills/list + resources/read work; github:// reads still go to the runner", async () => {
  const env = setup();
  const init = (await legacy(env, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } })).result;
  assert.deepEqual(init.capabilities.extensions[SKILLS_EXT], {});
  assert.match(init.instructions, /skill:\/\/github-mcp\/safe-code-change\/SKILL\.md/);
  const l = (await legacy(env, "skills/list")).result;
  assert.equal(l.skills.length, 4);
  const rd = (await legacy(env, "resources/read", { uri: l.skills[1].uri })).result;
  assert.match(rd.contents[0].text, /# Read a repository/);
  forwarded = 0;
  await legacy(env, "resources/read", { uri: "github://o/r/README.md" });
  assert.ok(forwarded > 0, "github:// resources keep the runner path");
});

test("SKILLS=off: no extension, methods not found, no skill resources", async () => {
  const env = setup({ SKILLS: "off" });
  let r = await modern(env, "server/discover");
  assert.ok(!(r.body.result.capabilities.extensions || {})[SKILLS_EXT]);
  r = await modern(env, "skills/list");
  assert.equal(r.body.error.code, -32601);
  r = await modern(env, "resources/list");
  assert.deepEqual(r.body.result.resources, []);
  const init = (await legacy(env, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } })).result;
  assert.ok(!(init.capabilities.extensions || {})[SKILLS_EXT]);
  const e = await legacy(env, "skills/get", { uri: "skill://github-mcp/read-repository/SKILL.md" });
  assert.equal(e.error.code, -32601);
});
