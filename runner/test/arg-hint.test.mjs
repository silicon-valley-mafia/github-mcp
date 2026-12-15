// "did you mean" for unknown arguments (bug hunt 2026-12-13, from real audit-log mistakes).
import test from "node:test";
import assert from "node:assert/strict";
import { closestArg, argHint } from "../arg-hint.mjs";
import * as A from "../aggregator.mjs";
import { guard } from "../github-api.mjs";

const AL = ["method", "owner", "page", "perPage", "repo", "resource_id", "workflow_jobs_filter"];

test("closestArg: case / underscore, small slips, one name inside the other; nothing far-fetched", () => {
  assert.equal(closestArg("per_page", AL), "perPage");
  assert.equal(closestArg("Repo", AL), "repo");
  assert.equal(closestArg("ownr", AL), "owner");
  assert.equal(closestArg("resourceid", AL), "resource_id");
  assert.equal(closestArg("keep_fields", ["path", "fields", "verbosity"]), "fields");
  assert.equal(closestArg("grep", ["owner", "repo"]), null, "4 letters, 2 edits: no hint");
  assert.equal(closestArg("run_id", ["owner", "repo", "job_id", "pattern"]), null, "a different id is not a slip");
  assert.equal(closestArg("label", ["owner", "repo", "state"]), null);
  assert.equal(closestArg("", AL), null);
  assert.equal(closestArg("ref", ["refresh_token"]), null, "short names are not matched by being inside a long one");
  assert.equal(closestArg("perpage", ["per_pages", "perPage"]), "perPage", "the closest wins, not the first");
});

test("argHint text: one name, several names, none", () => {
  assert.equal(argHint(["per_page"], AL), " (did you mean perPage?)");
  assert.equal(argHint(["per_page", "zz", "Repo"], AL), " (did you mean perPage for per_page, repo for Repo?)");
  assert.equal(argHint(["zz"], AL), "");
});

test("official tool refusal names the right argument (audit 2026-12-12: actions_list per_page)", () => {
  const T = { name: "actions_list", inputSchema: { type: "object", properties: Object.fromEntries(AL.map((k) => [k, {}])) } };
  assert.equal(A.unknownArgs(T, { owner: "o", per_page: 5 }, { official: true }),
    `unknown argument(s) per_page (did you mean perPage?); actions_list takes ${AL.join(", ")}. Nothing was read or changed.`);
});

test("github_api refusal: close name suggested, else REST parameters point to query", () => {
  assert.match(guard({}, { path: "/repos/me/r", keep_fields: ["a"] }), /^unknown argument\(s\) keep_fields \(did you mean fields\?\); github_api takes /);
  assert.match(guard({}, { path: "/repos/me/r", per_page: 4 }), /^unknown argument\(s\) per_page \(REST parameters go in query, e\.g\. query: \{"per_page": \.\.\.\}, or in the path after \?\); github_api takes /);
});

test("audit 2026-12-15: jq (gh CLI habit) hints fields, only where fields exists", () => {
  assert.equal(closestArg("jq", ["method", "path", "fields"]), "fields");
  assert.equal(closestArg("jq", ["method", "path"]), null);
  assert.equal(argHint(["jq"], ["path", "fields"]), " (did you mean fields?)");
});
