import { withModePreserve } from './filemode.mjs';
// custom GitHub MCP - file tools (added 2026-12-01, asked for by the VLSI coach):
//   copy_path       copy / move / rename files inside a repository by re-using their blobs (no bytes travel), or
//                   from another repository (the runner copies the bytes; nothing passes through the caller)
//   concat_parts    join part files (x.001, x.002, ...) into one file on the server, checked by SHA-256
//   read_file_padded  return a file (or blob) as base64 padded past a minimum size, so clients that keep small tool
//                   results inline in the chat save it to disk instead; size + SHA-256 + git blob sha to verify
// Loaded by runner/server.mjs. Per-caller permissions come later (TODO #76); every tool checks ALLOWED_OWNERS and
// the write-path rules (.github/workflows/ and .git are refused).
import { checkRepo, checkWritePath, checkReadPath, checkMessage, explain404, commitChanges, explainBadTree, gitBlobSha, sha256, readRaw, refRefusal } from "./aggregator.mjs";

const MAX_FILE = 100 * 1024 * 1024;
const MAX_PAD = 2 * 1024 * 1024;
const SHA_RE = /^[0-9a-f]{40}$/;
const REF_BAD = /[\s~^:?*[\\]|\.\.|^\/|\/$|\/\/|@\{|\.lock$|^-/;
import { refWhy } from "./extra-tools.mjs";
import { GIT_BLOB_MIN_BYTES, isTooLarge, bigBlobPusher } from "./big-blobs.mjs";
import { gzipSync } from "node:zlib";
// read_file_padded slices (2026-12-11, asked for by the VLSI coach): one call returns up to MAX_PADDED_SLICE bytes of
// any file up to MAX_FILE, so a 100 MB file needs 6 calls instead of ~100 x 1 MiB parts. The live-tested ceiling is
// in docs/commands/notes/read_file_padded.md.
const MAX_PADDED_SLICE = 16 * 1024 * 1024;
const encPath = (p) => String(p).split("/").map(encodeURIComponent).join("/");

function checkBranch(b) {
  if (typeof b !== "string" || !b) throw new Error("bad branch name: it is empty");
  if (b.length > 250) throw new Error(`bad branch name: ${b.length} characters, at most 250`);
  if (REF_BAD.test(b)) throw new Error(`bad branch name "${b.slice(0, 100)}": ${refWhy(b)}`);
  return b;
}

// Walks the tree of a commit to one path. Returns { sha, mode, type } or null (also null when a parent is a file).
export async function lookupPath(gh, owner, repo, treeSha, path) {
  const parts = String(path).split("/");
  let tree = treeSha;
  for (let i = 0; i < parts.length; i++) {
    const t = (await gh("GET", `/repos/${owner}/${repo}/git/trees/${tree}`)).data;
    const e = (t.tree || []).find((x) => x.path === parts[i]);
    if (!e) return null;
    if (i === parts.length - 1) return { sha: e.sha, mode: e.mode, type: e.type, size: e.size };
    if (e.type !== "tree") return null;
    tree = e.sha;
  }
  return null;
}

async function headOf(gh, owner, repo, ref) {
  const branch = checkBranch(ref);
  let r;
  try { r = await gh("GET", `/repos/${owner}/${repo}/git/ref/heads/${encPath(branch)}`, undefined, { allow: [404] }); } catch (e) {
    if (e.status !== 404) throw e;
    r = { status: 404 };
  }
  if (r.status === 404) {
    // Bug hunt 2026-12-10: copy_path on a repository that does not exist said "branch main not found".
    let gone = false;
    try { gone = (await gh("GET", `/repos/${owner}/${repo}`, undefined, { allow: [404] })).status === 404; } catch (e) { gone = e.status === 404; }
    throw new Error(gone ? `repository ${owner}/${repo} not found (or the token cannot see it); nothing written`
      : `branch ${branch} not found in ${owner}/${repo}; nothing written (check the name with list_branches)`);
  }
  const head = r.data.object.sha;
  const tree = (await gh("GET", `/repos/${owner}/${repo}/git/commits/${head}`)).data.tree.sha;
  return { head, tree };
}

export async function rawBlob(gh, owner, repo, sha) {
  let buf = await gh("GET", `/repos/${owner}/${repo}/git/blobs/${sha}`, undefined, { accept: "application/vnd.github.raw+json", raw: true });
  if (gitBlobSha(buf) !== sha) {
    try {
      const j = JSON.parse(buf.toString("utf8"));
      if (j && j.encoding === "base64" && typeof j.content === "string") buf = Buffer.from(j.content, "base64");
    } catch {}
  }
  if (gitBlobSha(buf) !== sha) throw new Error(`blob ${sha} came back with different bytes; nothing written`);
  return buf;
}

const S = (props, required) => ({ type: "object", properties: props, required, additionalProperties: false });
const str = (description) => ({ type: "string", description });
const num = (description) => ({ type: "integer", description });
const bool = (description) => ({ type: "boolean", description });
const OWNER = str("Repository owner (user or organization), e.g. octocat");
const REPO = str("Repository name");

export const FILE_TOOLS = [
  {
    name: "copy_path",
    description:
      "Copy, move or rename files on the server without sending their bytes: inside one repository the new paths " +
      "re-use the existing blobs (any size, one commit); with source_owner/source_repo the runner copies the bytes " +
      "across (up to 100 MB per file). delete_source turns a copy into a move. Refuses to overwrite unless overwrite " +
      "is true. Files only (no folders); up to 100 items per call.",
    inputSchema: S({
      owner: OWNER, repo: REPO, branch: str("Branch to commit to"), message: str("Commit message"),
      items: {
        type: "array", minItems: 1, maxItems: 100,
        items: S({ from: str("Source file path"), to: str("Destination file path") }, ["from", "to"]),
      },
      source_owner: str("Optional: copy from another repository (owner)"),
      source_repo: str("Optional: copy from another repository (name)"),
      source_branch: str("Branch to read from (default: branch, or the source repo's default branch)"),
      delete_source: bool("Delete the source files in the same commit (same repository only)"),
      overwrite: bool("Allow replacing existing destination files"),
      expected_head_sha: str("Optional: only commit if the branch is exactly at this commit"),
    }, ["owner", "repo", "branch", "message", "items"]),
  },
  {
    name: "concat_parts",
    description:
      "Join part files (e.g. x.zip.001, x.zip.002, ...) in the given order into one file, on the server side, in one " +
      "commit; the parts' bytes never pass through you. Result up to 100 MB. expected_sha256 refuses on mismatch. " +
      "delete_parts removes the parts in the same commit.",
    inputSchema: S({
      owner: OWNER, repo: REPO, branch: str("Branch to read the parts from and commit to"), message: str("Commit message"),
      parts: { type: "array", minItems: 1, maxItems: 1000, items: { type: "string" }, description: "Part paths, in order" },
      target: str("Path of the joined file"),
      expected_sha256: str("Optional: SHA-256 (hex) the joined file must have"),
      delete_parts: bool("Delete the parts in the same commit"),
      overwrite: bool("Allow replacing an existing target"),
    }, ["owner", "repo", "branch", "message", "parts", "target"]),
  },
  {
    name: "read_file_padded",
    description:
      "Read a file (up to 100 MB) as base64 in big slices (up to 16 MiB per call) inside a result padded to at least " +
      "min_output_bytes (default 65536), for clients that save big tool results to disk. Decode content_base64 only " +
      "(ignore padding; gunzip it first when compression is gzip); check size and sha256 of the slice, then file_sha256 " +
      "of the joined file. A bigger file comes back in parts: use next_call with blob_sha and next_offset until next_offset is null. " +
      "Give path (+ ref) or blob_sha.",
    inputSchema: S({
      owner: OWNER, repo: REPO, path: str("File path (or use blob_sha)"), ref: str("Branch, tag or commit (default: default branch)"),
      blob_sha: str("Full 40-character blob sha instead of path"),
      min_output_bytes: num("Pad the result to at least this many bytes (default 65536, max 2097152)"),
      offset: num("Start byte of the slice (default 0); use next_offset from the previous reply"),
      length: num("Bytes in this slice (default and max 16777216 = 16 MiB)"),
      compression: { type: "string", enum: ["none", "gzip"], description: "gzip: content_base64 holds the slice gzip-compressed (Python: gzip.decompress); size and sha256 stay those of the uncompressed slice. Default none" },
    }, ["owner", "repo"]),
  },
];

export function makeFileTools({ gh, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  return {
    async copy_path(a) {
      checkRepo(a.owner, a.repo);
      checkMessage(a.message);
      const branch = checkBranch(a.branch);
      if (!Array.isArray(a.items) || !a.items.length || a.items.length > 100) throw new Error("items must have 1 to 100 entries");
      const cross = !!(a.source_owner || a.source_repo);
      const sOwner = a.source_owner || a.owner, sRepo = a.source_repo || a.repo;
      if (cross) checkRepo(sOwner, sRepo);
      if (cross && a.delete_source) throw new Error("delete_source works only inside one repository; nothing written");
      // Another branch of the same repository: the source is read there, but a delete entry would land on `branch` -
      // removing whatever file has that path HERE while the source stays put (bug hunt 2026-12-10).
      const otherBranch = !cross && !!a.source_branch && a.source_branch !== branch;
      if (otherBranch && a.delete_source) {
        throw new Error(`delete_source works only inside one branch: the files are read from ${a.source_branch} but the commit goes to ${branch}, ` +
          `so the source would stay and the same path on ${branch} would be deleted instead. Copy without delete_source, then delete on ${a.source_branch}; nothing written`);
      }
      const seen = new Set();
      for (const it of a.items) {
        checkReadPath(it.from); checkWritePath(it.to, a.owner, a.repo);
        if (a.delete_source) checkWritePath(it.from, a.owner, a.repo);
        if (!cross && !otherBranch && it.from === it.to) throw new Error(`from and to are the same (${it.to}); nothing written`);
        if (seen.has(it.to)) throw new Error(`destination ${it.to} given twice; nothing written`);
        seen.add(it.to);
      }
      // Agent review G26 (2026-12-13): across repositories the bytes went through the REST blob API only, which GitHub
      // refuses near 30-48 MB ("too large") although this tool promises 100 MB. Now the same rule as commitChanges
      // (big-blobs.mjs): files >= GIT_BLOB_MIN_BYTES are pushed with git to a throwaway ref (deleted at the end),
      // smaller ones use REST and fall back to git on "too large". Each blob is uploaded once, also across retries.
      const carriers = [], uploaded = new Set();
      const putBlob = async (buf, want) => {
        if (uploaded.has(want)) return want;
        const p = bigBlobPusher();
        let sha = null;
        if (!(p && buf.length >= GIT_BLOB_MIN_BYTES)) {
          try { sha = (await gh("POST", `/repos/${a.owner}/${a.repo}/git/blobs`, { content: buf.toString("base64"), encoding: "base64" })).data.sha; }
          catch (e) { if (!isTooLarge(e) || !p) throw e; }
        }
        if (!sha) {
          if (!p) throw new Error("file too large for GitHub's REST blob API and no git pusher is set up; nothing written");
          carriers.push(await p({ owner: a.owner, repo: a.repo, blobs: [buf] }));
          sha = want;
        }
        uploaded.add(sha);
        return sha;
      };
      try {
      for (let attempt = 1; attempt <= 3; attempt++) {
        const dst = await headOf(gh, a.owner, a.repo, branch);
        if (a.expected_head_sha && a.expected_head_sha !== dst.head) throw new Error(`branch ${branch} is at ${dst.head}, not ${a.expected_head_sha}; nothing written`);
        let src = dst;
        if (cross || (a.source_branch && a.source_branch !== branch)) {
          let sb = a.source_branch;
          if (!sb) sb = cross ? (await gh("GET", `/repos/${sOwner}/${sRepo}`)).data.default_branch : branch;
          src = await headOf(gh, sOwner, sRepo, sb);
        }
        const tree = [];
        const report = [];
        for (const it of a.items) {
          const e = await lookupPath(gh, sOwner, sRepo, src.tree, it.from);
          if (!e || e.type !== "blob") throw new Error(`${it.from} is not a file in ${sOwner}/${sRepo}; nothing written`);
          if (e.mode === "120000") throw new Error(`${it.from} is a symbolic link; nothing written`);
          const d = await lookupPath(gh, a.owner, a.repo, dst.tree, it.to);
          // A folder at the destination would be replaced as a whole by this one file (live 2026-12-05): never.
          if (d && d.type === "tree") throw new Error(`${it.to} is a folder on ${branch}; copying a file there would replace the whole folder; nothing written`);
          if (d && !a.overwrite) throw new Error(`${it.to} already exists (pass overwrite: true); nothing written`);
          let sha = e.sha;
          if (cross) {
            if ((e.size || 0) > MAX_FILE) throw new Error(`${it.from} is over 100 MB; nothing written`);
            const buf = uploaded.has(e.sha) ? null : await rawBlob(gh, sOwner, sRepo, e.sha);
            const got = buf ? await putBlob(buf, gitBlobSha(buf)) : e.sha;
            if (got !== e.sha) throw new Error(`copied blob for ${it.from} has a different sha; nothing written`);
            sha = got;
          }
          tree.push({ path: it.to, mode: e.mode === "100755" ? "100755" : "100644", type: "blob", sha });
          // A source that is also a destination (swap a<->b, rotation) is overwritten, not deleted: GitHub applies tree
          // entries in order, so a later delete would remove the file another item just wrote (live 2026-12-05).
          // Bug hunt 2026-12-13: one source copied to two places (a->b, a->c) queued its delete twice; once is enough.
          if (a.delete_source && !seen.has(it.from) && !tree.some((x) => x.path === it.from && x.sha === null)) tree.push({ path: it.from, mode: "100644", type: "blob", sha: null });
          report.push({ from: it.from, to: it.to, blob_sha: e.sha, bytes: e.size ?? null });
        }
        let t;
        try { t = await gh("POST", `/repos/${a.owner}/${a.repo}/git/trees`, { base_tree: dst.tree, tree }); }
        catch (e) { throw await explainBadTree(gh, a.owner, a.repo, branch, a.items.map((x) => x.to), dst.head, e); }
        const c = await gh("POST", `/repos/${a.owner}/${a.repo}/git/commits`, { message: a.message, tree: t.data.sha, parents: [dst.head] });
        const done = { written: true, commit: c.data.sha, parent: dst.head, branch, moved: !!a.delete_source, cross_repo: cross, files: report, attempts: attempt };
        let u;
        try {
          u = await gh("PATCH", `/repos/${a.owner}/${a.repo}/git/refs/heads/${encPath(branch)}`, { sha: c.data.sha, force: false }, { allow: [409, 422] });
        } catch (e) {
          if (e.status !== undefined) throw e;
          // Connection dropped: GitHub may still have moved the branch. Check before reporting (and never retry
          // blindly, which could commit the copy twice).
          const now = await headOf(gh, a.owner, a.repo, branch);
          if (now.head === c.data.sha) return { ...done, note: "connection dropped; checked afterwards: written" };
          // agent review 2026-12-13: someone may have committed on top of ours already; then the copy WAS written and
          // a retry (with overwrite) could undo their edit. Our commit inside the branch history = written.
          let rel = null;
          try {
            const cmp = await gh("GET", `/repos/${a.owner}/${a.repo}/compare/${c.data.sha}...${now.head}`, undefined, { allow: [404] });
            rel = cmp && cmp.status === 200 && cmp.data ? cmp.data.status : null;
          } catch {}
          if (rel === "ahead" || rel === "identical") return { ...done, note: `connection dropped; checked afterwards: written (the branch has moved on to ${now.head}, which contains this commit)` };
          if (rel === null) throw new Error(`connection dropped while moving ${branch}; could not check afterwards whether commit ${c.data.sha} is in the branch (now at ${now.head}). The copy MAY have been written: check the branch history before retrying`);
          throw new Error(`connection dropped while moving ${branch}; checked afterwards: not written (branch is at ${now.head}). Safe to retry`);
        }
        if (u.status === 409 || u.status === 422) {
          const refused = refRefusal(u, branch);
          if (refused) throw refused;
          if (a.expected_head_sha) throw new Error(`branch ${branch} moved while committing; nothing written`);
          continue;
        }
        return done;
      }
      throw new Error(`branch ${branch} kept moving (3 tries); nothing written`);
      } finally {
        for (const c of carriers) await c.cleanup().catch(() => false); // G26: throwaway refs never stay behind
      }
    },

    async concat_parts(a) {
      checkRepo(a.owner, a.repo); checkWritePath(a.target, a.owner, a.repo);
      checkBranch(a.branch);
      if (!Array.isArray(a.parts) || !a.parts.length || a.parts.length > 1000) throw new Error("parts must have 1 to 1000 entries");
      a.parts.forEach((p) => { checkReadPath(p); if (a.delete_parts) checkWritePath(p, a.owner, a.repo); });
      if (a.parts.includes(a.target) && !a.delete_parts) throw new Error("target is one of the parts; nothing written");
      const want = a.expected_sha256 ? String(a.expected_sha256).toLowerCase() : null;
      if (want && !/^[0-9a-f]{64}$/.test(want)) throw new Error("expected_sha256 must be 64 hex characters");
      let info = null;
      const once = () => commitChanges(withModePreserve(gh), {
        owner: a.owner, repo: a.repo, branch: a.branch, message: a.message,
        build: async (head) => {
          const tree = (await gh("GET", `/repos/${a.owner}/${a.repo}/git/commits/${head}`)).data.tree.sha;
          if (!a.overwrite && !a.parts.includes(a.target) && await lookupPath(gh, a.owner, a.repo, tree, a.target)) {
            throw new Error(`${a.target} already exists (pass overwrite: true); nothing written`);
          }
          const bufs = [];
          let total = 0;
          const parts = [];
          for (const p of a.parts) {
            const e = await lookupPath(gh, a.owner, a.repo, tree, p);
            if (!e || e.type !== "blob") throw new Error(`part ${p} not found on ${a.branch}; nothing written`);
            total += e.size || 0;
            if (total > MAX_FILE) throw new Error("joined file would be over 100 MB; nothing written");
            const buf = await rawBlob(gh, a.owner, a.repo, e.sha);
            bufs.push(buf);
            parts.push({ path: p, bytes: buf.length, blob_sha: e.sha });
          }
          const bytes = Buffer.concat(bufs);
          if (bytes.length > MAX_FILE) throw new Error("joined file would be over 100 MB; nothing written");
          const got = sha256(bytes);
          if (want && got !== want) throw new Error(`joined SHA-256 is ${got}, not ${want}; nothing written`);
          info = { parts, bytes: bytes.length, sha256: got };
          const files = [{ path: a.target, bytes }];
          // Bug hunt 2026-12-13: a part listed twice (allowed: its bytes are joined twice) was also deleted twice - two
          // tree entries for one path, which commit_files refuses as "given twice". Each path is deleted once now.
          if (a.delete_parts) for (const p of new Set(a.parts)) if (p !== a.target) files.push({ path: p, delete: true });
          return files;
        },
      });
      // Live 2026-12-08 (e2e-tools 48036512485): write_binary of part 2 succeeded, then concat_parts read the branch
      // and saw only part 1 - GitHub can answer a branch read with the previous commit for a moment after a write
      // (same lag patch_text retries since 2026-12-04). Two retries re-read the branch; a part that is really missing
      // still fails, 4.5 s later. Nothing is written by a failed attempt.
      let r;
      for (let i = 0; ; i++) {
        try { r = await once(); break; } catch (e) {
          if (i >= 2 || !/^part .+ not found on /.test(String(e && e.message))) throw e;
          await sleep(1500 * (i + 1));
        }
      }
      const f = r.files[a.target];
      return { written: true, commit: r.commit, target: a.target, bytes: info.bytes, sha256: info.sha256, git_blob_sha: f && f.blob_sha, parts: info.parts, parts_deleted: !!a.delete_parts, attempts: r.attempts };
    },

    async read_file_padded(a) {
      checkRepo(a.owner, a.repo);
      let buf, label;
      if (a.blob_sha) {
        const sha = String(a.blob_sha).toLowerCase();
        if (!SHA_RE.test(sha)) throw new Error("blob_sha must be a full 40-character sha (hexadecimal: 0-9, a-f)");
        buf = await rawBlob(gh, a.owner, a.repo, sha);
        label = { blob_sha: sha };
      } else {
        if (!a.path) throw new Error("give path or blob_sha");
        checkReadPath(a.path);
        // Bug hunt 2026-12-10 (live): a missing file said only "GitHub API 404: Not Found"; same explanation as read_file_any_size now
        try { buf = await readRaw(gh, a.owner, a.repo, a.path, a.ref); } catch (e) { throw await explain404(gh, a.owner, a.repo, a.ref, a.path, e); }
        label = { path: a.path, ref: a.ref || null };
      }
      if (buf.length > MAX_FILE) throw new Error(`file is ${buf.length} bytes; read_file_padded takes files up to 100 MB`);
      const offset = a.offset === undefined ? 0 : Number(a.offset);
      if (!Number.isInteger(offset) || offset < 0) throw new Error("offset must be a whole number, 0 or more");
      if (offset > buf.length || (offset === buf.length && buf.length > 0)) throw new Error(`offset ${offset} is past the end of the file (${buf.length} bytes)`);
      let length = a.length === undefined ? MAX_PADDED_SLICE : Number(a.length);
      if (!Number.isInteger(length) || length < 1) throw new Error("length must be a whole number, 1 or more");
      length = Math.min(length, MAX_PADDED_SLICE);
      const comp = a.compression === undefined ? "none" : String(a.compression);
      if (comp !== "none" && comp !== "gzip") throw new Error(`compression must be none or gzip (got ${comp.slice(0, 20)})`);
      const slice = buf.subarray(offset, Math.min(buf.length, offset + length));
      const stop = offset + slice.length;
      const whole = offset === 0 && slice.length === buf.length;
      const fileSha = sha256(buf);
      const sent = comp === "gzip" ? gzipSync(slice, { level: 6 }) : slice;
      const min = Math.min(MAX_PAD, Math.max(0, a.min_output_bytes === undefined ? 65536 : Number(a.min_output_bytes) || 0));
      const out = { ...label, size: slice.length, sha256: whole ? fileSha : sha256(slice), git_blob_sha: gitBlobSha(buf),
        file_size: buf.length, file_sha256: fileSha, offset, next_offset: stop < buf.length ? stop : null,
        encoding: "base64", compression: comp };
      if (comp === "gzip") { out.compressed_size = sent.length; out.compressed_sha256 = sha256(sent); }
      out.content_base64 = sent.toString("base64");
      out.how_to_use = (comp === "gzip" ? "base64-decode content_base64, then gunzip; " : "decode content_base64 only; ") +
        "padding is filler; check size and sha256 of this slice" +
        (out.next_offset === null ? (whole ? "" : "; join all slices in offset order and check file_sha256") :
          `; then call again with offset ${out.next_offset} and blob_sha ${out.git_blob_sha} instead of path/ref and check file_sha256 of the joined bytes at the end`);
      const base = Buffer.byteLength(JSON.stringify(out));
      const need = min - base - 16;
      out.padding = need > 0 ? ".".repeat(need) : "";
      if (out.next_offset !== null) out.next_call = { owner: a.owner, repo: a.repo, blob_sha: out.git_blob_sha, offset: out.next_offset, length: slice.length, compression: out.compression };
      return out;
    },
  };
}
