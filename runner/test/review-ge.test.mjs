// Agent review 2026-12-13 (TODO 376), batch G-E: G28 resolve-once (connect-time address check), G27 write_binary /
// upload_release_asset url use the same checks, G25 one regex time budget per patch_text call.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { guardedLookup, makeGuardedFetch } from "../net-guard.mjs";
import { makeSafeFetch } from "../server.mjs";
import { applyEdits, regexBudget, REGEX_TOTAL_MS } from "../text-edits.mjs";

const resolver = (map) => (host, opts, cb) => setImmediate(() => (map[host] ? cb(null, map[host]) : cb(Object.assign(new Error("nope"), { code: "ENOTFOUND" }))));

test("G28 guardedLookup: any private address refuses; public passes in both callback shapes", async () => {
  const L = guardedLookup(resolver({
    "pub.test": [{ address: "93.184.216.34", family: 4 }],
    "rebind.test": [{ address: "93.184.216.34", family: 4 }, { address: "127.0.0.1", family: 4 }],
    "v6.test": [{ address: "::ffff:10.0.0.1", family: 6 }],
    "nat64.test": [{ address: "64:ff9b::a9fe:a9fe", family: 6 }],
  }));
  const call = (h, o) => new Promise((ok) => L(h, o, (...a) => ok(a)));
  const [e1, a1, f1] = await call("pub.test", {});
  assert.equal(e1, null); assert.equal(a1, "93.184.216.34"); assert.equal(f1, 4);
  const [e2, list] = await call("pub.test", { all: true });
  assert.equal(e2, null); assert.deepEqual(list, [{ address: "93.184.216.34", family: 4 }]);
  for (const h of ["rebind.test", "v6.test", "nat64.test"]) {
    const [e] = await call(h, {});
    assert.equal(e && e.code, "EPRIVATEADDR", h);
  }
  assert.equal((await call("missing.test", {}))[0].code, "ENOTFOUND");
});

test("G28 guardedFetch: the CONNECT-time lookup decides (a name that resolves to 127.0.0.1 never connects)", async () => {
  let asked = 0;
  const f = makeGuardedFetch({ resolve: (h, o, cb) => { asked++; resolver({ "rebind.test": [{ address: "127.0.0.1", family: 4 }] })(h, o, cb); } });
  await assert.rejects(f("https://rebind.test/x"), /local or private address/);
  assert.ok(asked >= 1, "the socket's own lookup ran through the guard");
  await assert.rejects(f("http://example.com/"), /https/);
  await assert.rejects(f("https://127.0.0.1/"), /local or private/);
  await assert.rejects(f("https://[::1]/"), /local or private/);
  const src = fs.readFileSync(new URL("../url-tools.mjs", import.meta.url), "utf8");
  assert.match(src, /makeUrlTools\(\{ gh, fetchImpl = guardedFetch,/, "fetch_url connects through the guard by default");
});

test("G27 makeSafeFetch (write_binary / upload_release_asset url): fetch_url's host checks + guarded default", async () => {
  let reached = 0;
  const sf = makeSafeFetch(async () => { reached++; return new Response("ok"); });
  for (const u of ["https://100.64.1.1/x", "https://[fd00::1]/x", "https://198.18.0.1/x", "https://[::ffff:127.0.0.1]/x", "https://0x7f000001/x"]) {
    await assert.rejects(sf(u), /local or private/, u);
  }
  assert.equal(reached, 0, "refused before any request");
  const src = fs.readFileSync(new URL("../server.mjs", import.meta.url), "utf8");
  assert.match(src, /export function makeSafeFetch\(fetchImpl = guardedFetch,/);
});

test("G25 patch_text: one regex time budget per call; an exhausted budget refuses the next regex edit", () => {
  assert.equal(applyEdits("a b a", [{ regex: "a", new: "x", count: 0 }], "\n").text, "x b x");
  const b = regexBudget(REGEX_TOTAL_MS);
  b.left = 0;
  assert.throws(() => applyEdits("aaa", [{ regex: "a", new: "x", count: 0 }], "\n", b), /used its 6 s of regex time/);
  // a shared budget is spent across calls (= files of one patch_text call)
  const s = regexBudget(50);
  const slow = { regex: "(a+)+$", new: "x" };
  assert.throws(() => applyEdits("a".repeat(28) + "!", [slow], "\n", s), /ran out of its 6 s of regex time|took longer/);
  assert.ok(s.left <= 0, "the slow edit used the budget up");
  const src = fs.readFileSync(new URL("../extra-tools.mjs", import.meta.url), "utf8");
  assert.match(src, /const rx = regexBudget\(\), thread=regexRunner\(\);[\s\S]{0,150}const once = [\s\S]{0,500}for \(const t of targets\)[\s\S]{0,1200}\?thread\.edits:applyEdits;\s*try \{ r = await edit\(old\.toString\("utf8"\), t\.edits, eolOf\(old\), rx\)/);
});
