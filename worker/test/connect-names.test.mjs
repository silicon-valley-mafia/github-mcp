import test from "node:test";
import assert from "node:assert/strict";
import { parseTokenAccess, parseExtraTokens, extraTokensHeader } from "../src/profiles.js";
import { parseRule, normRuleToken } from "../src/token-rules.js";

test("#187 token lists accept app:<account> and app:*", () => {
  assert.deepEqual(parseTokenAccess("main, app:Alice, app:*"), ["main", "app:alice", "app:*"]);
  assert.deepEqual(parseExtraTokens("friend app:bob"), ["friend", "app:bob"]);
  assert.equal(extraTokensHeader({ token_access: ["main", "app:alice"] }), "app:alice");
  assert.equal(parseTokenAccess("app:"), undefined);
  assert.equal(parseTokenAccess("app:bad name!"), undefined);
  assert.equal(parseExtraTokens("app:-x"), undefined);
});

test("#187 repo rules accept app:<account> (not app:*)", () => {
  assert.deepEqual(parseRule("alice/proj = app:Alice only").rule, { repo: "alice/proj", token: "app:alice", only: true });
  assert.equal(normRuleToken("app:*"), null);
  assert.equal(normRuleToken("app"), "reserve", "plain app stays the reserve alias");
});
