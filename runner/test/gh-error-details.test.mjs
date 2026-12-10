// Bug hunt 2026-12-10: update_repository with a bad topic answered only "GitHub API 422: Validation Failed".
import test from "node:test";
import assert from "node:assert/strict";
import { ghError, ghErrorDetails, makeGh } from "../aggregator.mjs";
import { makeExtraTools } from "../extra-tools.mjs";

process.env.ALLOWED_OWNERS = process.env.ALLOWED_OWNERS || "me";
const OWNER = process.env.ALLOWED_OWNERS.split(",")[0].trim();

test("ghError: errors[] details are kept (message, else resource field code)", () => {
  const e = ghError(422, { message: "Validation Failed", errors: [{ resource: "Repository", field: "topics", code: "invalid" }, { message: "Topics must start with a lowercase letter or number" }] });
  assert.equal(e.status, 422);
  assert.equal(e.message, "GitHub API 422: Validation Failed (Repository topics invalid; Topics must start with a lowercase letter or number)");
  assert.equal(ghError(404, { message: "Not Found" }).message, "GitHub API 404: Not Found", "no errors[]: unchanged");
  assert.equal(ghError(500, "").message, "GitHub API 500: ");
  assert.equal(ghErrorDetails(["plain words"]), " (plain words)");
  assert.equal(ghErrorDetails([]), "");
});

test("ghError: a raw-mode JSON body is read for its message (read_blob 404 showed the whole JSON)", () => {
  const e = ghError(404, '{"message":"Not Found","documentation_url":"https://docs.github.com/rest/git/blobs#get-a-blob","status":"404"}');
  assert.equal(e.message, "GitHub API 404: Not Found");
  assert.equal(ghError(502, "<html>bad gateway</html>").message, "GitHub API 502: <html>bad gateway</html>", "non-JSON text unchanged");
});

test("makeGh: a 422 with errors[] reaches the caller with the details", async () => {
  const body = JSON.stringify({ message: "Validation Failed", errors: [{ resource: "Label", field: "name", code: "already_exists" }] });
  const gh = makeGh("t", async () => ({ status: 422, ok: false, headers: { get: () => null }, text: async () => body }), { sleep: async () => {}, retries: 0 });
  await assert.rejects(gh("POST", "/repos/o/r/labels", { name: "x" }), /GitHub API 422: Validation Failed \(Label name already_exists\)$/);
});

test("update_repository: a bad topic is refused before any GitHub call (other settings untouched)", async () => {
  const calls = [];
  const gh = async (m, u) => { calls.push(`${m} ${u}`); return { status: 200, data: { owner: { login: OWNER }, name: "r" } }; };
  const t = makeExtraTools({ gh });
  await assert.rejects(t.update_repository({ owner: OWNER, repo: "r", description: "new", topics: ["ok-topic", "Bad Topic!", "-dash"] }),
    /^Error: bad topic\(s\) "bad topic!", "-dash": a topic is lowercase letters, digits and hyphens.*nothing changed$/);
  assert.deepEqual(calls, [], "no PATCH of the description, no PUT of topics");
  await t.update_repository({ owner: OWNER, repo: "r", topics: ["Ok-Topic", "vlsi"] });
  assert.ok(calls.includes(`PUT /repos/${OWNER}/r/topics`), `valid topics still go through: ${calls.join(", ")}`);
  assert.ok(!calls.some((c) => c.startsWith("PATCH ")), "no settings were given, so no PATCH");
});
