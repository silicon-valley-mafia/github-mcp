// scripts/cf-vpc.sh (#104): find-or-create of the two named tunnels + Workers VPC Services against a mock Cloudflare
// API. The mock is a fake `curl` first on PATH (no sockets), keeping its state in a JSON file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "cf-vpc.sh");
// Linux only: the script runs on ubuntu runners; macOS ships bash 3.2 (no inherit_errexit), Windows has no bash by default.
const linuxOnly = process.platform !== "linux" ? "bash script for the ubuntu runner; covered on Linux" : false;
// #149: RHEL-family container images ship without jq; the script needs it (and says so - test below).
const hasJq = !linuxOnly && spawnSync("bash", ["-c", "command -v jq"]).status === 0;
const skip = linuxOnly || (hasJq ? false : "jq not installed here (the missing-jq message is tested separately)");

// Fake curl: understands the flags cf-vpc.sh uses (-X, URL, --oauth2-bearer, --data); prints the JSON reply.
const FAKE = `#!/usr/bin/env node
const fs = require("fs");
const a = process.argv.slice(2);
let method = "GET", url = "", tok = "", data = "";
for (let i = 0; i < a.length; i++) {
  if (a[i] === "-X") method = a[++i];
  else if (a[i] === "--oauth2-bearer") tok = a[++i];
  else if (a[i] === "--data") data = a[++i];
  else if (a[i] === "-H" || a[i] === "--max-time") i++;
  else if (/^https?:/.test(a[i])) url = a[i];
}
const f = process.env.FAKE_CF_STATE;
const st = JSON.parse(fs.readFileSync(f, "utf8"));
st.calls.push({ method, url, tok });
const save = () => fs.writeFileSync(f, JSON.stringify(st));
const out = (o) => { save(); process.stdout.write(JSON.stringify(o)); };
const ok = (result) => out({ success: true, errors: [], result });
if (tok !== "tok") out({ success: false, errors: [{ message: "Authentication error" }] });
else {
  const u = new URL(url);
  const p = u.pathname.replace(/^\\/client\\/v4\\/accounts\\/acc/, "");
  let m;
  if (p === "/cfd_tunnel" && method === "GET") ok(st.tunnels.filter((t) => t.name === u.searchParams.get("name")));
  else if (p === "/cfd_tunnel" && method === "POST") {
    const b = JSON.parse(data); const t = { id: "tun-" + (st.tunnels.length + 1), name: b.name, config_src: b.config_src };
    st.tunnels.push(t); ok(t);
  } else if ((m = p.match(/^\\/cfd_tunnel\\/([^/]+)\\/token$/))) ok("token-for-" + m[1]);
  else if (p === "/connectivity/directory/services" && method === "GET") ok(st.services);
  else if (p === "/connectivity/directory/services" && method === "POST") {
    const s = { service_id: "svc-" + (st.services.length + 1), ...JSON.parse(data) }; st.services.push(s); ok(s);
  } else if ((m = p.match(/^\\/connectivity\\/directory\\/services\\/([^/]+)$/)) && method === "PUT") {
    const i = st.services.findIndex((s) => s.service_id === m[1]); st.services[i] = { service_id: m[1], ...JSON.parse(data) }; ok(st.services[i]);
  } else out({ success: false, errors: [{ message: "not found" }] });
}
`;

function setup(state) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cfvpc-"));
  fs.writeFileSync(path.join(dir, "curl"), FAKE, { mode: 0o755 });
  const stateFile = path.join(dir, "state.json");
  fs.writeFileSync(stateFile, JSON.stringify({ calls: [], ...state }));
  const read = () => JSON.parse(fs.readFileSync(stateFile, "utf8"));
  const run = (args, token = "tok") => new Promise((resolve) => {
    execFile("bash", [SCRIPT, ...args], {
      env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, FAKE_CF_STATE: stateFile,
        CF_API_BASE: "https://cf.test/client/v4", CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: "acc" },
    }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
  });
  return { run, read, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test("ensure creates both tunnels and services once, then is a no-op", { skip }, async () => {
  const m = setup({ tunnels: [], services: [] });
  try {
    const a = await m.run(["ensure"]);
    assert.equal(a.code, 0, a.stderr);
    assert.equal(a.stdout, "default tun-1 svc-1\nh tun-2 svc-2\n");
    let st = m.read();
    assert.deepEqual(st.tunnels.map((t) => [t.name, t.config_src]), [["github-mcp-runner", "cloudflare"], ["github-mcp-runner-h", "cloudflare"]]);
    assert.deepEqual(st.services[0], { service_id: "svc-1", type: "http", name: "github-mcp-runner", http_port: 8090, host: { ipv4: "127.0.0.1", network: { tunnel_id: "tun-1" } } });
    assert.ok(st.calls.every((c) => c.tok === "tok"));
    const n = st.calls.length;
    const b = await m.run(["ensure"]);
    assert.equal(b.stdout, a.stdout);
    assert.equal(b.stderr, "");
    st = m.read();
    assert.ok(st.calls.slice(n).every((c) => c.method === "GET"), "second ensure must not write");
  } finally { m.done(); }
});

test("ensure repoints a service whose tunnel changed; lookup never writes", { skip }, async () => {
  const m = setup({
    tunnels: [{ id: "tun-new", name: "github-mcp-runner" }],
    services: [{ service_id: "svc-old", type: "http", name: "github-mcp-runner", http_port: 8090, host: { ipv4: "127.0.0.1", network: { tunnel_id: "tun-gone" } } }],
  });
  try {
    const l = await m.run(["lookup"]);
    assert.equal(l.stdout, "default tun-new svc-old\nh - -\n");
    assert.ok(m.read().calls.every((c) => c.method === "GET"));
    const e = await m.run(["ensure"]);
    assert.equal(e.code, 0, e.stderr);
    assert.match(e.stderr, /updated service github-mcp-runner/);
    const s = m.read().services[0];
    assert.equal(s.host.network.tunnel_id, "tun-new");
    assert.equal(s.service_id, "svc-old");
  } finally { m.done(); }
});

test("token prints the run token; API errors fail without printing bodies", { skip }, async () => {
  const m = setup({ tunnels: [{ id: "tun-9", name: "github-mcp-runner-h" }], services: [] });
  try {
    const t = await m.run(["token", "h"]);
    assert.equal(t.stdout, "token-for-tun-9\n");
    const missing = await m.run(["token", "default"]);
    assert.notEqual(missing.code, 0);
    assert.match(missing.stderr, /no tunnel github-mcp-runner /);
    const bad = await m.run(["ensure"], "wrong");
    assert.notEqual(bad.code, 0);
    assert.match(bad.stderr, /failed: \["Authentication error"\]/);
    assert.equal(bad.stdout, "");
  } finally { m.done(); }
});

test("#149: without jq on PATH the script stops with a clear message, before any API call", { skip: linuxOnly }, async () => {
  const m = setup({ tunnels: [], services: [] });
  try {
    const bash = spawnSync("bash", ["-c", "command -v bash"]).stdout.toString().trim();
    const dir = path.dirname(m.read.toString().length ? fs.mkdtempSync(path.join(os.tmpdir(), "nojq-")) + "/x" : "");
    const r = await new Promise((resolve) => execFile(bash, [SCRIPT, "ensure"], {
      env: { PATH: dir, CLOUDFLARE_API_TOKEN: "tok", CLOUDFLARE_ACCOUNT_ID: "acc", CF_API_BASE: "https://cf.test/client/v4" },
    }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr })));
    assert.equal(r.code, 127, r.stderr);
    assert.match(r.stderr, /cf-vpc: jq is required .*dnf install jq/);
    assert.equal(r.stdout, "");
    assert.deepEqual(m.read().calls, [], "no API call");
    fs.rmSync(dir, { recursive: true, force: true });
  } finally { m.done(); }
});
