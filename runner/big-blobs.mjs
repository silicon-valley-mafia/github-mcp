// Big files (#79 part 7 load test finding, 2026-12-02): GitHub's REST blob API answers 422 "Sorry, your input was too
// large to process" for a 48 MB file (24 MB works), although git itself takes files up to 100 MB. So a big file is
// sent with git instead: a temporary orphan commit holding only the big blobs is pushed to a throwaway ref
// (refs/mcp-tmp/blobs-<random>, not a branch or tag, so no push workflow fires; a tag is used only if GitHub refuses
// that namespace), then commitChanges builds the real commit with the REST tree API as always (atomic, never
// forced, expected_head_sha / retries unchanged) pointing at those blob shas, and the throwaway ref is deleted.
// No clone or fetch: the carrier commit has no parent. Only pushes get a temporary repository-scoped Git credential store.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scratchRoot, childEnvBase } from "./paths.mjs";
import crypto from "node:crypto";
import { withGitCredential, sweepGitCredentials } from './git-credential.mjs';
import { spawnGit } from "./git-sessions.mjs";

// Files at least this big skip the REST blob API (it refused 48 MB live; 24 MB worked). Smaller files still fall back
// to git when GitHub answers "too large".
export const GIT_BLOB_MIN_BYTES = 30 * 1048576;
// All files of one commit go through git when together they are at least this big (one pack beats many big requests).
export const GIT_BATCH_MIN_BYTES = 64 * 1048576;
export const isTooLarge = (e) => !!e && e.status === 422 && /too large/i.test(String(e.message));

let pusher = null;
export function setBigBlobPusher(fn) { pusher = fn; }
export function bigBlobPusher() { return pusher; }

export function makeGitBlobPusher({ token, exec = spawnGit, root = path.join(scratchRoot(), "big-blobs"),
  remoteUrl = (o, r) => `https://github.com/${o}/${r}.git`, env = process.env, timeoutMs = 600000 } = {}) {
  const tok = () => (typeof token === "function" ? token() : token);
  const basicOf = (t) => Buffer.from(`x-access-token:${t}`).toString("base64");
  sweepGitCredentials(root);
  const scrub = (s,t) => { let out = String(s || ""); if (t) for (const x of [t, basicOf(t), encodeURIComponent(t)]) out = out.split(x).join("***"); return out.slice(0, 400); };
  function gitEnv(home) {
    return {
      ...childEnvBase(env), HOME: home, LANG: "C.UTF-8", GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "true",
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: env.GIT_ALLOW_PROTOCOL_TEST || "https",
      GIT_AUTHOR_NAME: "custom-github-mcp", GIT_AUTHOR_EMAIL: "custom-github-mcp@users.noreply.github.com",
      GIT_COMMITTER_NAME: "custom-github-mcp", GIT_COMMITTER_EMAIL: "custom-github-mcp@users.noreply.github.com",
      GIT_CONFIG_COUNT: '0',
    };
  }
  const PRE = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "protocol.file.allow=" + (env.GIT_ALLOW_PROTOCOL_TEST ? "always" : "never")];
  // -> { ref, cleanup() } once every blob is on GitHub. blobs: [Buffer]
  return async function push({ owner, repo, blobs, signal, until }) {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const dir = fs.mkdtempSync(path.join(root, "bb-"));
    const e = gitEnv(dir);
    const git = async (args, what) => {
      // A completed temporary carrier still needs cleanup even after cancellation.
      const uploading = !ref;
      if (uploading) signal?.throwIfAborted();
      const remaining = uploading && until != null ? until - Date.now() : timeoutMs;
      if (remaining <= 0) throw new DOMException('Archive upload deadline', 'TimeoutError');
      const selected=tok();
      const r=await withGitCredential(root,args[0]==='push' ? selected : null,[`${owner}/${repo}`],
        {cwd:dir,env:e,timeoutMs:Math.min(timeoutMs,remaining)},o=>exec([...PRE,...args],o));
      if (r.code !== 0) { const err = new Error(`${what}: ${scrub(r.stderr || r.stdout,selected)}`); err.gitCode = r.code; throw err; }
      return r;
    };
    const url = remoteUrl(owner, repo);
    let ref = null;
    try {
      await git(["init", "-q", "."], "git init");
      blobs.forEach((b, i) => fs.writeFileSync(path.join(dir, `blob-${i}`), b));
      await git(["add", "-A"], "git add");
      await git(["commit", "-q", "--no-gpg-sign", "-m", "custom GitHub MCP: temporary carrier for big files (deleted after use)"], "git commit");
      const id = crypto.randomBytes(8).toString("hex");
      for (const cand of [`refs/mcp-tmp/blobs-${id}`, `refs/tags/mcp-tmp-blobs-${id}`]) {
        try { await git(["push", "-q", url, `HEAD:${cand}`], "git push"); ref = cand; break; }
        catch (err) { if (!/refs\/mcp-tmp/.test(cand) || !/(deny|refus|not allowed|invalid|funny refname|rejected)/i.test(err.message)) throw err; }
      }
    } catch (err) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw err;
    }
    const cleanup = async () => {
      try { await git(["push", "-q", url, `:${ref}`], "git push --delete"); return true; }
      catch { return false; }
      finally { fs.rmSync(dir, { recursive: true, force: true }); }
    };
    return { ref, cleanup };
  };
}
