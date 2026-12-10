import test from "node:test";
import assert from "node:assert/strict";
import { makeGithubApi, missingFields } from "../github-api.mjs";
import { keepReply } from "../verbosity.mjs";

const ENV = { ALLOWED_OWNERS: "me" };
const PRS = [{ number: 1, title: "a", user: { login: "x" } }, { number: 2, title: "b", user: null }];

test("missingFields: typos named with the keys that are there; matches and empty lists -> null", () => {
  assert.deepEqual(missingFields(PRS, ["nubmer", "title"]), { missing: ["nubmer"], available: ["number", "title", "user"] });
  assert.equal(missingFields(PRS, ["number", "user.login"]), null);
  assert.equal(missingFields([], ["x"]), null);
  assert.equal(missingFields({ items: [] , total_count: 0 }, ["x"]), null);
  assert.deepEqual(missingFields({ total_count: 2, items: PRS }, ["titel"]).missing, ["titel"]);
  assert.equal(missingFields({ id: 1, tag_name: "v1", assets: [] }, ["id", "tag_name"]), null, "single object with one list");
  assert.equal(missingFields(PRS, null), null);
});

test("github_api: fields_not_found + keys_available in the reply", async () => {
  const gh = async () => ({ status: 200, data: PRS });
  const api = makeGithubApi({ gh, env: ENV });
  const r = await api.tools.github_api({ path: "/repos/me/r/pulls", fields: ["number", "titel"] });
  assert.deepEqual(r.fields_not_found, ["titel"]);
  assert.deepEqual(r.keys_available, ["number", "title", "user"]);
  const ok = await api.tools.github_api({ path: "/repos/me/r/pulls", fields: ["number"] });
  assert.equal(ok.fields_not_found, undefined);
});

test("github_api: show_tokens on GraphQL or not boolean is refused before any call", async () => {
  let calls = 0;
  const api = makeGithubApi({ gh: async () => { calls++; return { status: 200, data: {} }; }, env: ENV });
  await assert.rejects(api.tools.github_api({ graphql: "query { viewer { login } }", show_tokens: true }), /show_tokens works with REST paths only/);
  await assert.rejects(api.tools.github_api({ path: "/repos/me/r", show_tokens: "yes" }), /show_tokens must be true or false/);
  assert.equal(calls, 0);
});

test("keep_fields: a note names the keys not found; projection still returned", async () => {
  const reply = { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(PRS) }] } };
  const out = await keepReply(reply, ["nubmer", "titel"]);
  assert.deepEqual(JSON.parse(out.result.content[0].text), [{}, {}]);
  assert.match(out.result.content[1].text, /^keep_fields: not found in this reply: nubmer, titel \(keys here: number, title, user\)$/);
  const good = await keepReply(reply, ["number"]);
  assert.equal(good.result.content.length, 1);
});
