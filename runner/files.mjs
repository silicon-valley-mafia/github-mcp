// F3 (MCP files extension, see worker/src/files.js): the runner side of out-of-band file transfer. Only the Worker
// calls these routes (runner key); it has already checked the client's key, the signed target and the size.
//   PUT /files/<32 hex>   body = the file. Stored as a finished upload (UPLOAD_DIR/<id>/000000), usable as upload_id by
//                         write_binary / upload_release_asset. Headers: x-mcp-file-size (exact bytes, required),
//                         x-mcp-file-sha256 (optional hex; other bytes are refused). One write per id (409 after).
//                         Same disk limits as upload_chunk (checkUploadPiece). Written to <id>.part first and moved
//                         into place only when complete, so a tool never reads half a file.
//   GET /files/blob/<owner>/<repo>/<blob sha>   streams that git blob's exact bytes (download targets).
// Calls in flight count for the memory guard (hooks), so a hand-over waits for a running transfer.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { checkUploadPiece } from "./upload-store.mjs";
import {ensureUploads} from './paths.mjs';

export const MAX_FILE = 100_000_000;
const PUT_RE = /^\/files\/([0-9a-f]{32})$/;
const BLOB_RE = /^\/files\/blob\/([A-Za-z0-9-]{1,39})\/((?!\.{1,2}\/)[A-Za-z0-9._-]{1,100})\/([0-9a-f]{40})$/;

export function withFiles(inner, { root, keyOk, fetchBlob, ownerAllowed = () => true, hooks = {}, env = process.env }) {
  const stats = { uploads: 0, upload_bytes: 0, upload_refused: 0, downloads: 0 };
  const send = (res, status, obj) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
  async function put(req, res, id) {
    const size = Number(req.headers["x-mcp-file-size"]);
    const want = String(req.headers["x-mcp-file-sha256"] || "").toLowerCase();
    if (!Number.isInteger(size) || size < 1 || size > MAX_FILE) return send(res, 400, { error: "x-mcp-file-size must be 1..100000000" });
    if (want && !/^[0-9a-f]{64}$/.test(want)) return send(res, 400, { error: "x-mcp-file-sha256 must be 64 hex characters" });
    const dir = path.join(root, id), part = path.join(root, `${id}.part`);
    try {if(!fs.statSync(ensureUploads(root)).isDirectory())throw Error()} catch {return send(res,507,{error:'upload storage unavailable'})}
    if (fs.existsSync(dir)) return send(res, 409, { error: "this upload target was used already" });
    try { checkUploadPiece(root, { id, isNew: true, addBytes: size, env }); }
    catch { stats.upload_refused++; return send(res,507,{error:'upload storage unavailable or limit reached (check UPLOAD_MAX_OPEN and disk limits)'}); }
    let fd;
    try { fd = fs.openSync(part, "wx"); } catch { return send(res, 409, { error: "this upload target is being written already" }); }
    const hash = crypto.createHash("sha256");
    let n = 0, bad = null;
    try {
      for await (const c of req) {
        n += c.length;
        if (n > size) { bad = `more than the declared ${size} bytes`; break; }
        hash.update(c);
        fs.writeSync(fd, c);
      }
    } catch { bad = 'upload interrupted'; }
    try { fs.closeSync(fd); } catch { bad = 'could not store the upload'; }
    if (!bad && n !== size) bad = `got ${n} bytes, the declared size is ${size}`;
    const sha = hash.digest("hex");
    if (!bad && want && sha !== want) bad = `SHA-256 ${sha} differs from the declared ${want}`;
    if (bad) { fs.rmSync(part, { force: true }); stats.upload_refused++; return send(res, 400, { error: `upload refused, nothing kept: ${bad}` }); }
    try {
      fs.mkdirSync(dir);
      fs.renameSync(part, path.join(dir, "000000"));
    } catch { fs.rmSync(part, { force: true }); return send(res,409,{error:'could not store the upload'}); }
    stats.uploads++; stats.upload_bytes += n;
    return send(res, 201, { upload_id: id, size: n, sha256: sha });
  }
  async function blob(req, res, owner, repo, sha) {
    if (!ownerAllowed(owner)) return send(res, 403, { error: "owner not allowed on this server" });
    let r;
    try { r = await fetchBlob(owner, repo, sha); } catch { return send(res,502,{error:'could not fetch blob'}); }
    if (!r?.ok || !r.body) return send(res,r?.status===404?404:502,{error:'could not fetch blob'});
    res.writeHead(200, { "content-type": "application/octet-stream", ...(r.headers.get("content-length") ? { "content-length": r.headers.get("content-length") } : {}) });
    stats.downloads++;
    await new Promise((ok) => { const s = Readable.fromWeb(r.body); s.on("error", () => { res.destroy(); ok(); }); res.on("close", ok); s.pipe(res); });
  }
  const handler = async (req, res) => {
    const url = String(req.url || "").split("?")[0];
    const p = req.method === "PUT" ? PUT_RE.exec(url) : null;
    const b = req.method === "GET" ? BLOB_RE.exec(url) : null;
    if (!p && !b) {
      if (req.method === 'GET' && url.startsWith('/files/blob/')) return keyOk(req) ? send(res,400,{error:'invalid blob path'}) : send(res,401,{error:'unauthorized'});
      return inner(req,res);
    }
    if (!keyOk(req)) return send(res, 401, { error: "unauthorized" });
    if (hooks.enter) hooks.enter();
    try { return p ? await put(req, res, p[1]) : await blob(req, res, b[1], b[2], b[3]); }
    catch {
      if (res.headersSent) return res.destroy();
      return send(res,p?507:502,{error:p?'could not store the upload':'could not fetch blob'});
    } finally { if (hooks.leave) hooks.leave(); }
  };
  handler.stats = () => ({ ...stats });
  return handler;
}
