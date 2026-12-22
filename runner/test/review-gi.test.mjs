// Agent review 2026-12-13, low list (batch G-I): workflow pins, timeouts, pipefail, layout restore, deploy ref,
// token-expiry exit code.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { checkTokens, report } from "../../scripts/token-expiry-check.mjs";

const WF = new URL("../../.github/workflows/", import.meta.url);
const files = fs.readdirSync(WF).filter((f) => f.endsWith(".yml"));
const read = (f) => fs.readFileSync(new URL(f, WF), "utf8");

test("every action is pinned by commit SHA", () => {
  for (const f of files) for (const m of read(f).matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)) {
    if (m[1].startsWith("./")) continue;
    assert.match(m[1], /@[0-9a-f]{40}$/, `${f}: ${m[1]}`);
  }
});

const matrixTimeout = /^    timeout-minutes: \$\{\{ startsWith\(matrix\.os, 'macos-'\) && (\d+) \|\| (\d+) \}\}\r?$/m;

test("macOS gets 40–45 minutes while Ubuntu and Windows retain their limits", () => {
  const expected = { "local-mode.yml": 15, "pc-audit-contract.yml": 5, "platform-e2e.yml": 25 };
  assert.deepEqual(files.filter(f => /\bmacos-(latest|\d+)/i.test(read(f))).sort(), Object.keys(expected));
  for (const [file, minutes] of Object.entries(expected)) {
    const jobs = read(file).split(/^  [\w-]+:\s*$/m).filter(job => /^    runs-on: \$\{\{ matrix\.os \}\}\r?$/m.test(job));
    assert.equal(jobs.length, 1, file);
    const match = jobs[0].match(matrixTimeout);
    assert.ok(match, file);
    assert.ok(+match[1] >= 40 && +match[1] <= 45, file);
    assert.equal(+match[2], minutes, file);
  }
});

test("every job that runs steps has a timeout", () => {
  for (const f of files) {
    const lines = read(f).split("\n");
    const start = lines.indexOf("jobs:");
    const jobs = [];
    for (let i = start + 1; i < lines.length; i++) if (/^  [A-Za-z0-9_-]+:\s*$/.test(lines[i])) jobs.push(i);
    jobs.forEach((i, n) => {
      const body = lines.slice(i, n + 1 < jobs.length ? jobs[n + 1] : lines.length).join("\n");
      if (/^    uses:/m.test(body)) return; // reusable workflow call
      if (/^    runs-on: \$\{\{ matrix\.os \}\}\r?$/m.test(body) && matrixTimeout.test(body)) return;
      assert.match(body, /^    timeout-minutes: \d+/m, `${f}: job ${lines[i].trim()}`);
    });
  }
});

test("run steps use bash with pipefail (shell: bash) except the Windows/macOS matrix workflows", () => {
  for (const f of files) {
    if (["local-mode.yml", "platform-e2e.yml"].includes(f)) continue;
    assert.match(read(f), /^defaults:\n  run:\n    shell: bash/m, f);
  }
});

test("e2e-layout restores only a variable it changed; deploy deploys main only", () => {
  const l = read("e2e-layout.yml");
  assert.ok(l.indexOf('echo "LAYOUT_CHANGED=1"') < l.indexOf("--body split"), "marked before the change");
  assert.match(l, /if \[ "\$\{LAYOUT_CHANGED:-\}" != 1 \]; then echo "RUNNER_LAYOUT was not changed by this run: nothing to restore"; exit 0; fi\n\s+if \[ -n "\$PREV_LAYOUT" \]/);
  assert.match(read("deploy.yml"), /if: github\.event_name != 'pull_request' && github\.ref == 'refs\/heads\/main'/);
});

test("token-expiry-check: a token it could not check fails the run", async () => {
  const env = { MCP_GH_PAT: "x", TOKEN_EXPIRY_DAYS: "14" };
  const down = await checkTokens({ env, fetchImpl: async () => { throw new Error("network down"); } });
  assert.equal(down.warning, true);
  assert.deepEqual(down.unchecked, ["MCP_GH_PAT"]);
  assert.match(report(down), /Could not check:\*\* MCP_GH_PAT/);
  const five = await checkTokens({ env, fetchImpl: async () => new Response("{}", { status: 502 }) });
  assert.equal(five.warning, true);
  const fine = await checkTokens({ env, fetchImpl: async () => new Response("{}", { status: 200, headers: { "github-authentication-token-expiration": "2099-01-01 00:00:00 UTC" } }) });
  assert.equal(fine.warning, false);
  assert.deepEqual(fine.unchecked, []);
});
