import test from "node:test";
import assert from "node:assert/strict";
import { FILES_EXT, clientFiles, withFileArgs, fileGate, base64Size, seal, unseal, handleUpload, downloadMeta, handleDownload, confirmedByFileState, serverSettings, maxInlineBytes, MAX_FILE } from "../src/files.js";

const RK = "runner-key-xxxxxxxxxxxx";
const env = (extra = {}) => ({ RUNNER_KEY: RK, TASK_STORE: {}, ...extra });
const caps = (f = { upload: {}, download: {} }) => ({ extensions: { [FILES_EXT]: f } });
const HEX = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"; // sha256("test")
const B64U = Buffer.from(HEX, "hex").toString("base64url");
const file = (x = {}) => ({ id: "f1", name: "a.bin", mimeType: "application/octet-stream", size: 4, ...x });
const base = { owner: "o", repo: "r", path: "a.bin", branch: "b", message: "m" };

test("capabilities: declared / upload / download, unknown revision ignored", () => {
  assert.deepEqual(clientFiles(caps()), { declared: true, upload: true, download: true });
  assert.deepEqual(clientFiles(caps({})), { declared: true, upload: false, download: false });
  assert.equal(clientFiles(caps({ revision: "2027", upload: {} })).declared, false);
  assert.equal(clientFiles(null).declared, false);
  assert.deepEqual(serverSettings(env(), 2097152), { upload: {}, maxInlineBytes: 1048576 });
  assert.deepEqual(serverSettings({}, 1000000), { maxInlineBytes: 700000 });
  assert.equal(maxInlineBytes(undefined), 1048576);
});

test("tools/list: file argument only for declaring clients and only on file tools; FILES=off", () => {
  const tools = [{ name: "write_binary", inputSchema: { type: "object", properties: { owner: {} } } }, { name: "read_blob", inputSchema: { type: "object", properties: {} } }];
  const out = withFileArgs(tools, caps(), env());
  assert.equal(out[0].inputSchema.properties.file["x-mcp-file"].maxSize, MAX_FILE);
  assert.deepEqual(out[0].inputSchema.properties.file.required, ["id", "mimeType", "size"]);
  assert.equal(out[1].inputSchema.properties.file, undefined);
  assert.equal(tools[0].inputSchema.properties.file, undefined, "original not changed");
  assert.equal(withFileArgs(tools, null, env()), tools);
  assert.equal(withFileArgs(tools, caps(), env({ FILES: "off" })), tools);
});

test("base64Size counts without decoding", () => {
  assert.equal(base64Size("dGVzdA=="), 4);
  assert.equal(base64Size("dGVz"), 3);
  assert.equal(base64Size("dGVzdA="), -1);
  assert.equal(base64Size("dGV*"), -1);
});

test("inline: data becomes content_base64, digest becomes expected_sha256", async () => {
  const g = await fileGate({ env: env(), name: "write_binary", args: { ...base, file: file({ data: "dGVzdA==", digest: { algorithm: "sha-256", value: B64U } }) }, outer: {}, caps: caps(), principal: "p" });
  assert.deepEqual(g.args, { ...base, content_base64: "dGVzdA==", expected_sha256: HEX });
});

test("inline refusals: size mismatch, over maxInlineBytes, bad base64, empty, two sources, bad digest", async () => {
  const run = (f, extra = {}, maxBody) => fileGate({ env: env(), name: "write_binary", args: { ...base, ...extra, file: f }, outer: {}, caps: caps(), principal: "p", maxBody });
  assert.match((await run(file({ data: "dGVzdA==", size: 5 }))).toolError, /holds 4 bytes/);
  assert.match((await run(file({ data: "dGVzdA==" }), {}, 4)).toolError, /maxInlineBytes/);
  assert.match((await run(file({ data: "!!!!" }))).toolError, /not valid base64/);
  assert.match((await run(file({ size: 0 }))).toolError, /empty/);
  assert.match((await run(file({ data: "dGVzdA==" }), { upload_id: "x" })).toolError, /not both/);
  assert.match((await run(file({ digest: { algorithm: "md5", value: "x" } }))).toolError, /digest/);
  assert.match((await run(file({ size: MAX_FILE + 1 }))).toolError, /limit/);
  assert.match((await run({ id: "x" })).toolError, /mimeType/);
});

test("upload_release_asset: mimeType and file name fill content_type / name", async () => {
  const g = await fileGate({ env: env(), name: "upload_release_asset", args: { owner: "o", repo: "r", tag: "v1", file: file({ data: "dGVzdA==", name: "../x/app.zip" }) }, outer: {}, caps: caps(), principal: "p" });
  assert.equal(g.args.content_type, "application/octet-stream");
  assert.equal(g.args.name, "app.zip");
});

test("other tools and calls without file pass", async () => {
  assert.deepEqual(await fileGate({ env: env(), name: "read_blob", args: { file: {} }, caps: caps() }), { pass: true });
  assert.deepEqual(await fileGate({ env: env(), name: "write_binary", args: base, caps: caps() }), { pass: true });
  assert.deepEqual(await fileGate({ env: env({ FILES: "off" }), name: "write_binary", args: { ...base, file: file() }, caps: caps() }), { pass: true });
});

test("out of band: upload_required, PUT target, retry with requestState runs once", async () => {
  const args = { ...base, file: file({ digest: { algorithm: "sha-256", value: B64U } }) };
  const g = await fileGate({ env: env(), name: "write_binary", args, outer: {}, caps: caps(), principal: "p" });
  assert.equal(g.upload.resultType, "upload_required");
  const u = g.upload.uploads[0];
  assert.equal(u.fileId, "f1"); assert.equal(u.method, "PUT"); assert.equal(u.credentials, "include");
  assert.match(u.path, /^\/files\/u\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  const used = new Set();
  const consume = async (k) => (used.has(k) ? false : (used.add(k), true));
  const r = await fileGate({ env: env(), name: "write_binary", args, outer: { requestState: g.upload.requestState }, caps: caps(), principal: "p", consume });
  assert.match(r.args.upload_id, /^[0-9a-f]{32}$/);
  assert.equal(r.args.expected_sha256, HEX);
  assert.equal(r.args.file, undefined);
  const t = await unseal(RK, "put", u.path.slice("/files/u/".length));
  assert.equal(t.k, r.args.upload_id); assert.equal(t.s, 4);
  const again = await fileGate({ env: env(), name: "write_binary", args, outer: { requestState: g.upload.requestState }, caps: caps(), principal: "p", consume });
  assert.equal(again.rpcError.code, -32602);
});

test("requestState: other principal, changed arguments, expired, forged -> -32602", async () => {
  const args = { ...base, file: file() };
  const g = await fileGate({ env: env(), name: "write_binary", args, outer: {}, caps: caps(), principal: "p", now: 1000 });
  const st = g.upload.requestState;
  const chk = (o) => fileGate({ env: env(), name: "write_binary", args, outer: { requestState: st }, caps: caps(), principal: "p", now: 2000, ...o });
  assert.equal((await chk({ principal: "q" })).rpcError.code, -32602);
  assert.equal((await chk({ args: { ...args, path: "b.bin" } })).rpcError.code, -32602);
  assert.equal((await chk({ now: 1000 + 31 * 60000 })).rpcError.code, -32602);
  // Forge by changing a character in the MIDDLE of the signature: a middle base64url character carries 6 full bits, so the
  // bytes always change. (Changing the LAST characters to "AA" kept the same bytes about 1 run in 1,024 - its 2 spare bits
  // are ignored - and the "forged" token was really the valid one: platform-e2e run 49255888945, AlmaLinux 9.)
  const i = st.length - 10;
  const forged = st.slice(0, i) + (st[i] === "A" ? "B" : "A") + st.slice(i + 1);
  assert.equal((await chk({ outer: { requestState: forged } })).rpcError.code, -32602);
  assert.equal((await chk({ env: env({ RUNNER_KEY: "other-valid-test-key" }) })).rpcError.code, -32602);
  assert.ok((await chk({})).args);
  assert.equal((await fileGate({ env: env(), name: "write_binary", args: { ...base, file: file({ data: "dGVzdA==" }) }, outer: { requestState: st }, caps: caps(), principal: "p" })).rpcError.code, -32602);
});

test("no data: client without upload -> -32021; runner without files / no store -> tool error", async () => {
  const args = { ...base, file: file() };
  const g = await fileGate({ env: env(), name: "write_binary", args, outer: {}, caps: caps({ download: {} }), principal: "p" });
  assert.equal(g.rpcError.code, -32021);
  assert.deepEqual(g.rpcError.data.requiredCapabilities.extensions[FILES_EXT], { upload: {} });
  assert.match((await fileGate({ env: env(), name: "write_binary", args, outer: {}, caps: caps(), principal: "p", runnerFiles: false })).toolError, /inline/);
  assert.match((await fileGate({ env: env({ TASK_STORE: undefined }), name: "write_binary", args, outer: {}, caps: caps(), principal: "p" })).toolError, /inline/);
});

test("seal/unseal: label separation and tampering", async () => {
  const t = await seal(RK, "put", { a: 1, e: Date.now() + 1000 });
  assert.equal((await unseal(RK, "put", t)).a, 1);
  assert.equal(await unseal(RK, "get", t), null);
  assert.equal(await unseal(RK, "put", "x.y.z"), null);
  assert.equal(await unseal(RK, "put", "@@.@@"), null);
});

test("PUT handler: principal, exact Content-Length, then forwarded", async () => {
  const g = await fileGate({ env: env(), name: "write_binary", args: { ...base, file: file() }, outer: {}, caps: caps(), principal: "p" });
  const tok = g.upload.uploads[0].path.slice("/files/u/".length);
  const req = (len) => new Request("https://w/mcp/files/u/x", { method: "PUT", headers: len === null ? {} : { "content-length": String(len) }, body: "test" });
  let got = null;
  const send = async (k, s, body) => { got = { k, s, text: await new Response(body).text() }; return new Response("{}", { status: 201 }); };
  assert.equal((await handleUpload(req(4), env(), "q", tok, send)).status, 403);
  assert.equal((await handleUpload(req(5), env(), "p", tok, send)).status, 400);
  assert.equal((await handleUpload(req(4), env(), "p", "bad", send)).status, 403);
  assert.equal((await handleUpload(req(4), env(), "p", tok, send)).status, 201);
  assert.equal(got.s, 4); assert.equal(got.text, "test"); assert.match(got.k, /^[0-9a-f]{32}$/);
});

test("download: _meta target for a verified blob, GET streams it for the same principal only", async () => {
  const facts = { path: "dir/a.bin", size: 4, sha256: HEX, git_blob_sha: "30d74d258442c7c65512eafab474568dd706c430", matches_github: true, mime: "application/octet-stream" };
  const m = await downloadMeta(env(), "p", "o", "r", facts);
  const d = m.downloads[0];
  assert.equal(d.name, "a.bin"); assert.equal(d.size, 4); assert.deepEqual(d.digest, { algorithm: "sha-256", value: B64U });
  assert.match(d.path, /^\/files\/d\//); assert.equal(d.credentials, "include");
  assert.equal(await downloadMeta(env(), "p", "o", "r", { ...facts, matches_github: false }), null);
  assert.equal(await downloadMeta(env(), "p", "o", "r", { size: 4 }), null);
  const tok = d.path.slice("/files/d/".length);
  let asked = null;
  const from = async (o, r, b) => { asked = [o, r, b]; return new Response("test"); };
  assert.equal((await handleDownload(env(), "q", tok, from)).status, 403);
  assert.equal((await handleDownload(env(), 'p', tok, from, Date.now(), ['o/other'])).status, 403);
  assert.equal(asked, null, 'narrowing the repo list blocks the signed target before runner access');
  const ok = await handleDownload(env(), "p", tok, from);
  assert.equal(ok.status, 200); assert.equal(await ok.text(), "test");
  assert.deepEqual(asked, ["o", "r", facts.git_blob_sha]);
  assert.match(ok.headers.get("content-disposition"), /a\.bin/);
  for (const path of ['Ā漢🚀.bin', 'a"\t\\\0.bin', "café'(*).bin", 'bad\ud800.bin']) {
    const meta = await downloadMeta(env(), 'p', 'o', 'r', { ...facts, path });
    const target = meta.downloads[0].path.slice('/files/d/'.length);
    const res = await handleDownload(env(), 'p', target, from, Date.now(), ['O/*']);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('accept-ranges'), 'none');
    const header = res.headers.get('content-disposition');
    assert.match(header, /^[\x20-\x7e]+$/);
    const [ascii, encoded] = header.split("; filename*=UTF-8''");
    assert.equal(ascii, `attachment; filename="${path.replace(/[^\x20-\x7e]|["\\]/gu, '_')}"`);
    assert.doesNotMatch(encoded, /['()*]/);
    assert.equal(decodeURIComponent(encoded), path.replace('\ud800', '\ufffd'));
  }
  assert.equal((await handleDownload(env(), "p", tok, async () => new Response("", { status: 404 }))).status, 502);
  assert.equal((await handleDownload(env(), "p", tok, from, Date.now() + 16 * 60000)).status, 403);
});

test("F2 + F3: a confirmed call gets an upload state that skips the form on the retry", async () => {
  const args = { owner: "o", repo: "r", tag: "v1", overwrite: true, file: file() };
  const o = { env: env(), name: "upload_release_asset", args, caps: caps(), principal: "p" };
  const g = await fileGate({ ...o, outer: { requestState: "confirm-state" }, confirmed: true });
  assert.equal(g.upload.resultType, "upload_required");
  assert.equal(await confirmedByFileState({ ...o, outer: { requestState: g.upload.requestState } }), true);
  assert.equal(await confirmedByFileState({ ...o, principal: "q", outer: { requestState: g.upload.requestState } }), false);
  assert.equal(await confirmedByFileState({ ...o, args: { ...args, tag: "v2" }, outer: { requestState: g.upload.requestState } }), false);
  const plain = await fileGate({ ...o, outer: {} });
  assert.equal(await confirmedByFileState({ ...o, outer: { requestState: plain.upload.requestState } }), false);
  assert.equal(await confirmedByFileState({ ...o, outer: { requestState: "confirm-state" } }), false);
  const inl = await fileGate({ ...o, args: { ...args, file: file({ data: "dGVzdA==" }) }, outer: { requestState: "confirm-state" }, confirmed: true });
  assert.equal(inl.args.content_base64, "dGVzdA==");
});
