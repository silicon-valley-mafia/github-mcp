// TODO #152 part 2: the owner can pin a connection's GitHub identity (admin page -> GitHub identity). The Worker
// always tells the runner (x-mcp-token-pin), never from the client; the runner enforces it (runner/token-choice.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { keyId, normalizeProfile, parseTokenChoice, tokenPinHeader } from "../src/profiles.js";
import { wideningChanges, riskyChanges, applyPreset, PRESET_FIELDS } from "../src/admin-status.js";
import worker, { _resetMemory, _resetSettings } from "../src/index.js";

const MCP_KEY = "client-key-pppppppppppppppp";
const RUNNER_KEY = "runner-key-pppppppppppppppp";
const TUNNEL = "https://pin-test-tunnel.trycloudflare.com";
function kv() {
  const m = new Map();
  return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : (t === "json" ? JSON.parse(v) : v); }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
}
let forwarded = [];
globalThis.fetch = async (url, init = {}) => {
  if (String(url) === `${TUNNEL}/mcp`) {
    forwarded.push({ headers: init.headers });
    const m = JSON.parse(init.body);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "ran" }], isError: false } }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return new Response(null, { status: 204 });
};
async function setup(profile) {
  _resetMemory(); _resetSettings();
  const env = { MCP_KEY, RUNNER_KEY, MCP_GH_PAT: "pat", GH_REPO: "o/github-mcp", STATE: kv(), WAKE_WAIT_MS: "0", WAKE_POLL_MS: "1", AUDIT: "off" };
  env.STATE.m.set("runner", JSON.stringify({ url: TUNNEL, run_id: "7", at: Date.now(), caps: ["unwrap"] }));
  if (profile) env.STATE.m.set("profiles", JSON.stringify({ version: 1, seeded: "x", connections: { [await keyId(MCP_KEY)]: profile } }));
  return env;
}
const call = (env, extraHeaders = {}) => worker.fetch(new Request("https://w.example.workers.dev/mcp", {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${MCP_KEY}`, "mcp-protocol-version": "2025-06-18", ...extraHeaders },
  body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "get_file_contents", arguments: { owner: "o", repo: "x", path: "a", token: "user" } } }),
}), env, { waitUntil() {} });

test("parseTokenChoice: values, aliases, invalid; normalizeProfile keeps it (invalid -> auto)", () => {
  for (const [v, want] of [[undefined, "auto"], [null, "auto"], ["", "auto"], ["default", "auto"], ["AUTO", "auto"], ["user", "user"], ["pat", "user"], ["me", "user"],
    ["reserve", "reserve"], [" App ", "reserve"], ["bot", "reserve"], ["both", undefined], ["user,reserve", undefined], [1, undefined]]) assert.equal(parseTokenChoice(v), want, String(v));
  assert.equal(normalizeProfile({}).token_choice, "auto");
  assert.equal(normalizeProfile({ token_choice: "app" }).token_choice, "reserve");
  assert.equal(normalizeProfile({ token_choice: "nonsense" }).token_choice, "auto");
  assert.equal(tokenPinHeader(null), "auto", "no profile (profiles off) = auto");
  assert.equal(tokenPinHeader(normalizeProfile({ token_choice: "user" })), "user");
});

test("x-mcp-token-pin: set from the profile on every tools/call; the client's own header is replaced", async () => {
  for (const [p, want] of [[{ tier: "read-write" }, "auto"], [{ tier: "read-write", token_choice: "user" }, "user"], [{ tier: "full", token_choice: "reserve" }, "reserve"], [null, "auto"]]) {
    const env = await setup(p); forwarded = [];
    await call(env, { "x-mcp-token-pin": "auto", "x-mcp-token-choice": "reserve" });
    assert.equal(forwarded.length, 1, JSON.stringify(p));
    assert.equal(forwarded[0].headers["x-mcp-token-pin"], want, JSON.stringify(p));
    assert.equal(forwarded[0].headers["x-mcp-token-choice"], undefined, "the client cannot set the runner's choice header");
  }
});

test("admin checks: removing a pin or reserve -> user widens; pinning narrows; never the big red warning", () => {
  const T = ["read-only", "read-write", "full"];
  const base = { tier: "read-write", repos: ["me/a"], write_branches: ["x"] };
  const w = (a, b) => wideningChanges({ ...base, token_choice: a }, { ...base, token_choice: b }, T);
  assert.deepEqual(w("user", "auto"), ["GitHub identity: user -> auto"]);
  assert.deepEqual(w("reserve", "auto"), ["GitHub identity: reserve -> auto"]);
  assert.deepEqual(w("reserve", "user"), ["GitHub identity: reserve -> user"]);
  assert.deepEqual(w("auto", "user"), []);
  assert.deepEqual(w("auto", "reserve"), []);
  assert.deepEqual(w("user", "reserve"), []);
  assert.deepEqual(w(undefined, undefined), [], "old profiles without the field = auto");
  assert.deepEqual(riskyChanges({ ...base, token_choice: "reserve" }, { ...base, token_choice: "auto" }, T), []);
  assert.ok(PRESET_FIELDS.includes("token_choice"));
  assert.equal(applyPreset({ token_choice: "auto" }, { token_choice: "reserve" }).token_choice, "reserve");
});
