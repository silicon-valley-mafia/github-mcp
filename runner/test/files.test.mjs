import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { Readable, Writable } from "node:stream";
import { withFiles } from "../files.mjs";

const HEX = crypto.createHash("sha256").update("test").digest("hex");
const ID = "0123456789abcdef0123456789abcdef";
function req(method, url, body = [], headers = {}, key = true) {
  const r = Readable.from(body.map((b) => Buffer.from(b)));
  r.method = method; r.url = url; r.headers = { ...(key ? { "x-runner-key": "k" } : {}), ...headers };
  return r;
}
function res() {
  const chunks = [];
  const w = new Writable({ write(c, _e, cb) { chunks.push(Buffer.from(c)); cb(); } });
  w.writeHead = (s, h) => { w.status = s; w.headers = h; };
  const end = w.end.bind(w);
  w.end = (d) => { if (d) chunks.push(Buffer.from(d)); return end(); };
  w.text = () => Buffer.concat(chunks).toString();
  w.json = () => JSON.parse(w.text());
  return w;
}
function setup(extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "files-"));
  let inner = 0, enter = 0, leave = 0;
  const h = withFiles(async (_q, s) => { inner++; s.writeHead(200, {}); s.end("inner"); }, {
    root, keyOk: (q) => q.headers["x-runner-key"] === "k", env: { UPLOAD_MIN_FREE_MB: "off" },
    hooks: { enter: () => enter++, leave: () => leave++ },
    fetchBlob: async (o, r, sha) => new Response(`${o}/${r}/${sha}`), ownerAllowed: (o) => o === "o", ...extra,
  });
  return { root, h, n: () => ({ inner, enter, leave }) };
}

test("PUT stores a finished upload, sha checked, one write only", async () => {
  const { root, h, n } = setup();
  const r = res();
  await h(req("PUT", `/files/${ID}`, ["te", "st"], { "x-mcp-file-size": "4", "x-mcp-file-sha256": HEX }), r);
  assert.equal(r.status, 201);
  assert.deepEqual(r.json(), { upload_id: ID, size: 4, sha256: HEX });
  assert.equal(fs.readFileSync(path.join(root, ID, "000000"), "utf8"), "test");
  assert.equal(fs.existsSync(path.join(root, `${ID}.part`)), false);
  const r2 = res();
  await h(req("PUT", `/files/${ID}`, ["test"], { "x-mcp-file-size": "4" }), r2);
  assert.equal(r2.status, 409);
  assert.deepEqual(n(), { inner: 0, enter: 2, leave: 2 });
});

test("PUT refusals keep nothing: short, long, wrong sha, bad size, no key", async () => {
  const cases = [
    [["tes"], { "x-mcp-file-size": "4" }, 400, /got 3 bytes/],
    [["testX"], { "x-mcp-file-size": "4" }, 400, /more than/],
    [["test"], { "x-mcp-file-size": "4", "x-mcp-file-sha256": "0".repeat(64) }, 400, /differs/],
    [["test"], { "x-mcp-file-size": "0" }, 400, /size/],
    [["test"], { "x-mcp-file-size": "4", "x-mcp-file-sha256": "xyz" }, 400, /64 hex/],
  ];
  for (const [body, hd, st, re] of cases) {
    const { root, h } = setup();
    const r = res();
    await h(req("PUT", `/files/${ID}`, body, hd), r);
    assert.equal(r.status, st); assert.match(r.json().error, re);
    assert.deepEqual(fs.readdirSync(root), []);
  }
  const { h } = setup();
  const r = res();
  await h(req("PUT", `/files/${ID}`, ["test"], { "x-mcp-file-size": "4" }, false), r);
  assert.equal(r.status, 401);
});

test("PUT respects the upload limits (UPLOAD_MAX_OPEN)", async () => {
  const { root, h } = setup({ env: { UPLOAD_MIN_FREE_MB: "off", UPLOAD_MAX_OPEN: "1" } });
  fs.mkdirSync(path.join(root, "fedcba9876543210"));
  fs.writeFileSync(path.join(root, "fedcba9876543210", "000000"), "old");
  const r = res();
  await h(req("PUT", `/files/${ID}`, ["test"], { "x-mcp-file-size": "4" }), r);
  assert.equal(r.status, 507); assert.match(r.json().error, /UPLOAD_MAX_OPEN/);
  assert.equal(fs.existsSync(path.join(root, ID)), false);
});
test('blob path rejects dot segments before fetch and failures hide private details',async t=>{
  let calls=0;
  const {h,root}=setup({fetchBlob:async()=>{calls++;throw Error('private-path');}});
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const get=async name=>{const r=res(); await h(req('GET',`/files/blob/o/${name}/${'a'.repeat(40)}`),r);return r;};
  for(const name of ['.','..','%2e%2e']) assert.equal((await get(name)).status,400);
  assert.equal(calls,0);
  const r=await get('valid.repo');
  assert.equal(r.status,502); assert.equal(r.json().error,'could not fetch blob');
  assert.equal(calls,1);
  fs.rmSync(root,{recursive:true}); fs.writeFileSync(root,'not a directory');
  const out=res(); await h(req('PUT',`/files/${ID}`,['test'],{'x-mcp-file-size':'4'}),out);
  assert.equal(out.status,507); assert.ok(!out.text().includes(root));
});

test("GET blob streams; owner check; other paths and methods pass through", async () => {
  const { h, n } = setup();
  const sha = "a".repeat(40);
  const r = res();
  await h(req("GET", `/files/blob/o/r.x/${sha}`), r);
  assert.equal(r.status, 200); assert.equal(r.text(), `o/r.x/${sha}`);
  for (const repo of ['.github','.hidden','...']) {
    const response=res();
    await h(req('GET',`/files/blob/o/${repo}/${sha}`),response);
    assert.equal(response.status,200); assert.equal(response.text(),`o/${repo}/${sha}`);
  }
  const r2 = res();
  await h(req("GET", `/files/blob/evil/r/${sha}`), r2);
  assert.equal(r2.status, 403);
  for (const [m, u] of [["POST", "/mcp"], ["GET", "/status"], ["GET", `/files/${ID}`], ["PUT", "/files/xyz"]]) {
    const q = res();
    await h(req(m, u), q);
    assert.equal(q.text(), "inner");
  }
  assert.equal(n().inner, 4);
});
