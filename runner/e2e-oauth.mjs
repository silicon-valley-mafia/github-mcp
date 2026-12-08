// Live check of the Worker's OAuth sign-in (#76 A1) - workflow "custom GitHub MCP - OAuth sign-in check".
// Does what Claude / ChatGPT do: 401 challenge -> metadata -> register -> approval (master password) -> token ->
// /mcp -> refresh -> revoke. Never writes to GitHub: the one write it tries must be REFUSED (new sign-ins are
// read-only). Never prints a token, the password or the Worker address. Needs OAUTH=on on the Worker.
// Env: WORKER_URL, ADMIN_MASTER_PASSWORD. The final revoke also removes the probe's connection "OAuth: e2e-oauth probe" (Worker 0.9.1+).
import crypto from "node:crypto";
import fs from "node:fs";

const W = String(process.env.WORKER_URL || "").replace(/\/+$/, "");
const PW = process.env.ADMIN_MASTER_PASSWORD || "";
const CB = "http://127.0.0.1:9/e2e-oauth-callback";
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`); return !!ok; };
const b64u = (b) => Buffer.from(b).toString("base64url");
const form = (o) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o).toString(), redirect: "manual" });
const rpc = (token, method, params, id = 1) => fetch(`${W}/mcp`, { method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, "x-mcp-test": "1" },
  body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
async function rpcJson(r) {
  const t = await r.text();
  try { return JSON.parse(t); } catch {}
  const line = t.split("\n").filter((l) => l.startsWith("data:")).pop();
  return line ? JSON.parse(line.slice(5)) : null;
}
const timed = async (fn) => { const t0 = Date.now(); const v = await fn(); return [v, Date.now() - t0]; };

async function main() {
  if (!W.startsWith("https://")) throw new Error("WORKER_URL missing");
  if (!PW) throw new Error("ADMIN_MASTER_PASSWORD missing (the approval page needs it)");

  // 1. challenge
  const [r401, ms401] = await timed(() => fetch(`${W}/mcp`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) }));
  const wa = r401.headers.get("www-authenticate") || "";
  if (!check("401 names the resource metadata", r401.status === 401 && /resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource\/mcp"/.test(wa),
    r401.status === 401 && !wa.includes("resource_metadata") ? "OAUTH is not on: set the variable OAUTH=on and run 'Worker settings'" : `${ms401} ms`)) return;

  // 2. metadata
  const [pr, msPr] = await timed(async () => (await fetch(`${W}/.well-known/oauth-protected-resource/mcp`)).json());
  check("resource metadata", pr.resource === `${W}/mcp` && pr.authorization_servers?.[0] === W, `${msPr} ms`);
  const [as, msAs] = await timed(async () => (await fetch(`${W}/.well-known/oauth-authorization-server`)).json());
  check("server metadata (S256, DCR, CIMD)", as.issuer === W && as.code_challenge_methods_supported?.includes("S256") &&
    !!as.registration_endpoint && as.client_id_metadata_document_supported === true, `${msAs} ms`);

  // 3. register
  const [reg, msReg] = await timed(async () => (await fetch(as.registration_endpoint, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "e2e-oauth probe", redirect_uris: [CB] }) })).json());
  if (!check("dynamic client registration", typeof reg.client_id === "string" && reg.client_id.startsWith("gmc."), `${msReg} ms`)) return;
  const badReg = await fetch(as.registration_endpoint, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "bad", redirect_uris: ["http://example.com/cb"] }) });
  check("registration refuses plain-http non-loopback redirect", badReg.status === 400);

  // 4. approval page
  const verifier = b64u(crypto.randomBytes(48));
  const challenge = b64u(crypto.createHash("sha256").update(verifier).digest());
  const state = b64u(crypto.randomBytes(12));
  const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: CB, code_challenge: challenge,
    code_challenge_method: "S256", state, resource: `${W}/mcp`, scope: "mcp" });
  const page = await fetch(`${as.authorization_endpoint}?${q}`, { redirect: "manual" });
  const html = await page.text();
  const req = /name="req" value="([^"]+)"/.exec(html)?.[1];
  check("approval page shown, framing blocked", page.status === 200 && !!req && page.headers.get("x-frame-options") === "DENY");
  if (!req) return;
  const noPkce = await fetch(`${as.authorization_endpoint}?${new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: CB, state })}`, { redirect: "manual" });
  check("PKCE required", noPkce.status === 302 && new URL(noPkce.headers.get("location")).searchParams.get("error") === "invalid_request");

  // 5. approve
  const ap = await fetch(as.authorization_endpoint, form({ req, password: PW, decision: "approve" }));
  const loc = ap.headers.get("location") ? new URL(ap.headers.get("location")) : null;
  const code = loc?.searchParams.get("code");
  if (!check("approval with the master password -> code", ap.status === 302 && !!code && loc.searchParams.get("state") === state && loc.searchParams.get("iss") === W,
    ap.status === 429 ? "approval locked after wrong passwords; wait 15 minutes" : ap.status === 401 ? "the master password was refused" : "")) return;

  // 6. token
  const [tokR, msTok] = await timed(() => fetch(as.token_endpoint, form({ grant_type: "authorization_code", code, redirect_uri: CB, client_id: reg.client_id, code_verifier: verifier, resource: `${W}/mcp` })));
  const tok = await tokR.json();
  if (!check("code -> access + refresh token", tokR.status === 200 && tok.token_type === "Bearer" && !!tok.access_token && !!tok.refresh_token, `${msTok} ms`)) return;
  const replay = await (await fetch(as.token_endpoint, form({ grant_type: "authorization_code", code, redirect_uri: CB, client_id: reg.client_id, code_verifier: verifier }))).json();
  check("code works only once", replay.error === "invalid_grant");

  // 7. /mcp with the access token
  const init = await rpcJson(await rpc(tok.access_token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e-oauth", version: "1" } }));
  check("initialize with the access token", !!init?.result?.serverInfo);
  const list = await rpcJson(await rpc(tok.access_token, "tools/list", {}, 2));
  const n = list?.result?.tools?.length || 0;
  check("tools/list with the access token", n > 0, `${n} tools`);
  const w = await rpcJson(await rpc(tok.access_token, "tools/call", { name: "create_branch", arguments: { owner: "example", repo: "example", branch: "e2e-oauth-never" } }, 3));
  const wt = w?.result?.content?.[0]?.text || "";
  check("new sign-in is read-only: a write is refused by the Worker", w?.result?.isError === true && /PERMISSION_DENIED/.test(wt));

  // 8. refresh
  const ref = await (await fetch(as.token_endpoint, form({ grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: reg.client_id }))).json();
  check("refresh -> new tokens (rotated)", !!ref.access_token && !!ref.refresh_token && ref.refresh_token !== tok.refresh_token);
  const ping = await rpc(ref.access_token, "ping", {}, 4);
  check("new access token works", ping.status === 200);

  // 9. revoke
  const rv = await fetch(as.revocation_endpoint, form({ token: ref.refresh_token, client_id: reg.client_id }));
  check("revoke accepted", rv.status === 200);
  let after = 0;
  for (let i = 0; i < 6 && after !== 401; i++) { // KV is eventually consistent across Cloudflare locations
    after = (await rpc(ref.access_token, "ping", {}, 5)).status;
    if (after !== 401) await new Promise((r) => setTimeout(r, 10000));
  }
  check("revoked sign-in: access token refused", after === 401);
}

main().catch((e) => check("run", false, String(e.message || e).slice(0, 200))).finally(() => {
  const failed = results.filter((r) => !r.ok).length;
  const lines = [`### OAuth sign-in check: ${results.length - failed}/${results.length} PASS`, "", "| check | result |", "|---|---|",
    ...results.map((r) => `| ${r.name} | ${r.ok ? "PASS" : "FAIL"}${r.detail ? ` (${r.detail})` : ""} |`)];
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n") + "\n");
  process.exit(failed ? 1 : 0);
});
