import test from "node:test";
import assert from "node:assert/strict";
import { makeGithubApi, hideTokens, TOKEN_HIDDEN, GITHUB_API_TOOL } from "../github-api.mjs";

const ENV = { ALLOWED_OWNERS: "me" };
const RAW = "https://raw.githubusercontent.com/me/r/main/a.txt?token=ABCDEF123";
function fakeGh(data) {
  const calls = [];
  const gh = async (method, url) => { calls.push({ method, url }); return { status: 200, data: typeof data === "function" ? data(url) : data }; };
  return { gh, calls };
}

test("hideTokens: clone token and raw ?token= hidden, others untouched, counted", () => {
  const c = { n: 0 };
  const out = hideTokens({ temp_clone_token: "AAA", name: "r", files: [{ download_url: RAW }, { download_url: "https://raw.githubusercontent.com/me/r/main/b.txt" }], html_url: "https://github.com/x?token=keep" }, c);
  assert.equal(out.temp_clone_token, TOKEN_HIDDEN);
  assert.equal(out.files[0].download_url, "https://raw.githubusercontent.com/me/r/main/a.txt");
  assert.equal(out.files[1].download_url, "https://raw.githubusercontent.com/me/r/main/b.txt");
  assert.equal(out.html_url, "https://github.com/x?token=keep");
  assert.equal(out.name, "r");
  assert.equal(c.n, 2);
  // empty / null clone tokens are not counted
  const c2 = { n: 0 };
  assert.deepEqual(hideTokens({ temp_clone_token: null, x: [1, "a", true] }, c2), { temp_clone_token: null, x: [1, "a", true] });
  assert.equal(c2.n, 0);
});

test("github_api: hidden by default with tokens_hidden; show_tokens keeps them", async () => {
  assert.equal(GITHUB_API_TOOL.inputSchema.properties.show_tokens.type, "boolean");
  const { gh } = fakeGh({ full_name: "me/r", temp_clone_token: "SECRET1" });
  const api = makeGithubApi({ gh, env: ENV });
  const r = await api.tools.github_api({ path: "/repos/me/r" });
  assert.equal(r.data.temp_clone_token, TOKEN_HIDDEN);
  assert.equal(r.tokens_hidden, 1);
  assert.ok(!JSON.stringify(r).includes("SECRET1"));
  const s = await api.tools.github_api({ path: "/repos/me/r", show_tokens: true });
  assert.equal(s.data.temp_clone_token, "SECRET1");
  assert.equal(s.tokens_hidden, undefined);
  // nothing to hide -> no tokens_hidden key
  const { gh: gh2 } = fakeGh({ full_name: "me/r" });
  const n = await makeGithubApi({ gh: gh2, env: ENV }).tools.github_api({ path: "/repos/me/r" });
  assert.equal(n.tokens_hidden, undefined);
});

test("github_api: lists and all_pages hide raw download tokens, fields still work", async () => {
  const list = [{ name: "a.txt", download_url: RAW }, { name: "b.txt", download_url: RAW.replace("a.txt", "b.txt") }];
  const { gh } = fakeGh(list);
  const api = makeGithubApi({ gh, env: ENV });
  const r = await api.tools.github_api({ path: "/repos/me/r/contents/t", fields: ["name", "download_url"] });
  assert.equal(r.tokens_hidden, 2);
  assert.ok(!JSON.stringify(r).includes("token="));
  const p = await api.tools.github_api({ path: "/repos/me/r/contents/t", all_pages: true });
  assert.equal(p.tokens_hidden, 2);
  assert.ok(!JSON.stringify(p.data).includes("token="));
});

test("github_api: show_tokens is a known argument (no unknown-argument refusal)", async () => {
  const { gh, calls } = fakeGh({});
  await makeGithubApi({ gh, env: ENV }).tools.github_api({ path: "/repos/me/r", show_tokens: false });
  assert.equal(calls.length, 1);
});
