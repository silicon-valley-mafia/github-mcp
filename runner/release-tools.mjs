// custom GitHub MCP - upload_release_asset (research #83 item 20 "releases + asset upload"; official server #1909).
// Creating / editing / publishing releases already works through github_api (POST/PATCH /repos/O/R/releases). What
// nothing else can do is the ASSET upload: it goes to uploads.github.com with the raw file bytes as the body, which a
// JSON tool argument can't carry. This tool takes the bytes from content_base64, an https url, an upload_id (big files
// sent in pieces with upload_chunk) or a file already in the repository (from_path), finds the release by tag (drafts
// too) or id, and uploads. An asset with the same name is refused unless overwrite is true (destructive: the new file
// is uploaded under a temporary name first, then the old asset is deleted and the new one renamed - so a failed upload
// never leaves the release without the file; bug hunt 2026-12-10, it used to delete first). The uploaded size is checked against the bytes sent. Checks ALLOWED_OWNERS.
import path from "node:path";
import crypto from "node:crypto";
import { checkRepo, checkReadPath, sourceBytes, readRaw, markUploadSpent, sha256, mimeOf } from "./aggregator.mjs";

const UPLOADS = "https://uploads.github.com";
const MAX_FILE = 100 * 1024 * 1024; // what this runner reads in one go (GitHub allows release assets up to 2 GiB)
const NAME_RE = /^[^/\\\x00-\x1f]{1,255}$/;
const enc = (s) => String(s).split("/").map(encodeURIComponent).join("/");

export const RELEASE_TOOLS = [
  {
    name: "upload_release_asset",
    description:
      "Upload a file as an asset of a GitHub release (create/edit/publish the release itself with github_api). The " +
      "release is found by tag (drafts too) or release_id. Bytes come from exactly one of: content_base64 (small), " +
      "url (https download), upload_id (big files sent in pieces with upload_chunk) or from_path (a file already in " +
      "this repository, at from_ref). An asset with the same name is refused unless overwrite is true (the old asset " +
      "is replaced only after the new file uploaded). Returns the asset id, size, sha256 and download link. Up to 100 MB per call.",
    inputSchema: {
      type: "object",
      properties: {
        owner: { type: "string", description: "Repository owner" },
        repo: { type: "string", description: "Repository name" },
        tag: { type: "string", description: "Release tag, e.g. v1.2.0 (give tag OR release_id); draft releases are found too" },
        release_id: { type: "integer", description: "Release id (give tag OR release_id)" },
        name: { type: "string", description: "Asset file name shown on the release, e.g. app-linux-x64.zip (default: the from_path file name)" },
        label: { type: "string", description: "Optional display label" },
        content_type: { type: "string", description: "MIME type (default: guessed from the name, else application/octet-stream)" },
        content_base64: { type: "string", description: "File bytes as base64 (small files)" },
        url: { type: "string", description: "https link the runner downloads" },
        upload_id: { type: "string", description: "id from upload_chunk (big files sent in pieces)" },
        from_path: { type: "string", description: "A file in this repository to attach (e.g. dist/app.zip)" },
        from_ref: { type: "string", description: "Branch, tag or commit for from_path (default: default branch)" },
        max_bytes: { type: "integer", description: "Download limit for url (default and max 100 MB)" },
        expected_sha256: { type: "string", description: "Refuse (nothing uploaded) if the bytes have another SHA-256" },
        overwrite: { type: "boolean", description: "Replace an existing asset with the same name (deleted only after the new file uploaded). Default false" },
      },
      required: ["owner", "repo"],
      additionalProperties: false,
    },
  },
];

// A release created a moment ago can be missing from the list for a second or two (seen live 2026-12-03 in e2e-tools:
// draft created, then "no release with tag"). The tag lookup tries again after these pauses before giving up.
export const TAG_RETRY_MS = [1500, 3000];
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

export function makeReleaseTools({ gh, fetchImpl = fetch, sleep = pause, retryMs = TAG_RETRY_MS }) {
  let calls = 0, uploaded = 0, bytesTotal = 0, replaced = 0;

  async function findRelease(a) {
    const base = `/repos/${a.owner}/${a.repo}/releases`;
    if (a.release_id !== undefined) {
      try { return (await gh("GET", `${base}/${Number(a.release_id)}`)).data; } catch (e) {
        if (e.status === 404) throw new Error(`release id ${a.release_id} not found in ${a.owner}/${a.repo}`);
        throw e;
      }
    }
    for (let attempt = 0; ; attempt++) {
      // /releases/tags/{tag} only sees PUBLISHED releases; look through the list (drafts included) first.
      for (let page = 1; page <= 3; page++) {
        const list = (await gh("GET", `${base}?per_page=100&page=${page}`)).data || [];
        const hit = list.find((r) => r.tag_name === a.tag);
        if (hit) return hit;
        if (list.length < 100) break;
      }
      try { return (await gh("GET", `${base}/tags/${enc(a.tag)}`)).data; } catch (e) {
        if (e.status !== 404) throw e;
        if (attempt < retryMs.length) { await sleep(retryMs[attempt]); continue; }
        throw new Error(`no release with tag "${a.tag}" in ${a.owner}/${a.repo} (create it first: github_api POST /repos/${a.owner}/${a.repo}/releases {"tag_name": "${a.tag}"})`);
      }
    }
  }

  return {
    stats: () => ({ calls, uploaded, bytes: bytesTotal, replaced }),
    tools: {
      async upload_release_asset(a = {}) {
        checkRepo(a.owner, a.repo);
        const hasTag = typeof a.tag === "string" && a.tag !== "", hasId = a.release_id !== undefined;
        if (hasTag === hasId) throw new Error("give exactly one of tag or release_id");
        if (hasId && !(Number.isInteger(Number(a.release_id)) && Number(a.release_id) > 0)) throw new Error("release_id must be a positive whole number");
        const sources = ["content_base64", "url", "upload_id", "from_path"].filter((k) => a[k] !== undefined && a[k] !== null && a[k] !== "");
        if (sources.length !== 1) throw new Error("give exactly one of content_base64, url, upload_id, from_path");
        if (a.from_ref !== undefined && sources[0] !== "from_path") throw new Error("from_ref goes with from_path only");
        if (a.from_path !== undefined) checkReadPath(a.from_path);
        const name = a.name !== undefined ? String(a.name) : a.from_path ? path.posix.basename(String(a.from_path)) : "";
        if (!name) throw new Error("name is required (the asset file name), unless from_path gives it");
        if (!NAME_RE.test(name) || name === "." || name === "..") throw new Error("name must be a plain file name (no / or \\, at most 255 characters)");
        if (a.label !== undefined && (typeof a.label !== "string" || a.label.length > 255)) throw new Error("label must be text of at most 255 characters");
        if (a.content_type !== undefined && !/^[\w.+-]+\/[\w.+-]+$/.test(String(a.content_type))) throw new Error("content_type must look like type/subtype, e.g. application/zip");
        if (a.expected_sha256 !== undefined && !/^[a-f0-9]{64}$/i.test(String(a.expected_sha256))) throw new Error("expected_sha256 must be 64 hex characters");
        calls++;

        const release = await findRelease(a);
        const bytes = sources[0] === "from_path"
          ? await readRaw(gh, a.owner, a.repo, a.from_path, a.from_ref)
          : await sourceBytes({ ...a, max_bytes: Math.min(Number(a.max_bytes) || MAX_FILE, MAX_FILE) }, fetchImpl);
        if (bytes.length > MAX_FILE) throw new Error(`file is ${bytes.length} bytes, over this tool's 100 MB limit`);
        const h = sha256(bytes);
        if (a.expected_sha256 && a.expected_sha256.toLowerCase() !== h) {
          return { uploaded: false, refused: true, reason: "sha256 mismatch, nothing uploaded", expected_sha256: a.expected_sha256, actual_sha256: h, bytes: bytes.length };
        }

        // Same name already there? GitHub would answer 422; say it plainly, or replace when asked.
        const assets = (await gh("GET", `/repos/${a.owner}/${a.repo}/releases/${release.id}/assets?per_page=100`)).data || [];
        const old = assets.find((x) => x.name === name);
        let replacedAsset = null;
        if (old) {
          if (a.overwrite !== true) {
            return { uploaded: false, refused: true, reason: `release ${release.tag_name} already has an asset named "${name}" (id ${old.id}, ${old.size} bytes); pass overwrite: true to replace it`, existing_asset_id: old.id };
          }
        }

        // Replacing: upload under a temporary name first. Only when that worked is the old asset deleted and the new
        // one renamed (GitHub has no atomic replace; a release can't hold two assets with one name).
        const upName = old ? `upload-${crypto.randomBytes(4).toString("hex")}.tmp` : name;
        const q = new URLSearchParams({ name: upName, ...(a.label ? { label: a.label } : {}) });
        const type = a.content_type || mimeOf(name) || "application/octet-stream";
        const r = await gh("POST", `${UPLOADS}/repos/${a.owner}/${a.repo}/releases/${release.id}/assets?${q}`, undefined, { rawBody: bytes, contentType: type });
        let asset = r.data || {};
        if (typeof asset.size === "number" && asset.size !== bytes.length) {
          throw new Error(`GitHub stored ${asset.size} bytes but ${bytes.length} were sent (asset id ${asset.id}${old ? `, uploaded as "${upName}"; the old "${name}" was NOT touched` : ""}); check the asset before using it`);
        }
        if (old) {
          await gh("DELETE", `/repos/${a.owner}/${a.repo}/releases/assets/${old.id}`);
          replacedAsset = { id: old.id, size: old.size };
          replaced++;
          try {
            asset = (await gh("PATCH", `/repos/${a.owner}/${a.repo}/releases/assets/${asset.id}`, { name, ...(a.label ? { label: a.label } : {}) })).data || asset;
          } catch (e) {
            throw new Error(`the new file is uploaded (asset ${asset.id}, named "${upName}") and the old "${name}" was deleted, but the rename failed: ${e.message}. ` +
              `Rename it: github_api PATCH /repos/${a.owner}/${a.repo}/releases/assets/${asset.id} {"name": "${name}"}`);
          }
        }
        if (sources[0] === "upload_id") markUploadSpent(a.upload_id,bytes);
        uploaded++; bytesTotal += bytes.length;
        return {
          uploaded: true,
          asset: { id: asset.id, name: asset.name, label: asset.label || null, size: asset.size, content_type: asset.content_type, state: asset.state, download_url: asset.browser_download_url },
          sha256: h, bytes: bytes.length,
          release: { id: release.id, tag: release.tag_name, draft: !!release.draft, prerelease: !!release.prerelease, url: release.html_url },
          ...(replacedAsset ? { replaced: replacedAsset } : {}),
        };
      },
    },
  };
}
