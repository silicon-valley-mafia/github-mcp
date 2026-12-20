// No secret in Git config, argv, or environment. Git's built-in helper matches
// HTTPS host AND path. The file lives outside the worktree for one command.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const active=new Set();
const prefix='.mcp-credential-';
export function sweepGitCredentials(root, now=Date.now()) {
  let entries;
  try {
    if (!fs.lstatSync(root).isDirectory()) return;
    entries=fs.readdirSync(root,{withFileTypes:true});
  } catch { return; }
  for(const entry of entries) {
    if(!entry.isFile() || !/^\.mcp-credential-[a-f0-9]{32}(?:\.lock)?$/.test(entry.name)) continue;
    const file=path.resolve(root,entry.name);
    if(active.has(file.replace(/\.lock$/,''))) continue;
    try { if(now-fs.lstatSync(file).mtimeMs>600000) fs.unlinkSync(file); } catch { /* retry next sweep */ }
  }
}

// The separate Git user must create its own 0600 file. Only the trusted
// launcher receives this payload over its existing private stdin pipe.
export function installStore({file,contents}) {
  if(!path.isAbsolute(file) || !/^\.mcp-credential-[a-f0-9]{32}$/.test(path.basename(file))) throw Error('Invalid Git credential file');
  fs.writeFileSync(file,contents,{flag:'wx',mode:0o600});
}
export function removeStore(file) {
  // Cleanup must never mask a completed push or the original Git error.
  for(const name of [file,file+'.lock']) {
    try { fs.rmSync(name,{force:true,maxRetries:3}); }
    catch {
      // Do not log paths, contents or the filesystem exception.
      try { console.warn('Git credential cleanup deferred to stale sweep'); } catch { /* best effort */ }
    }
  }
}

export async function withGitCredential(root,token,repos,options,execute) {
  // Includes local commands without credentials and carrier-ref cleanup.
  sweepGitCredentials(root);
  if(!token || !repos.length) return execute(options);
  if(typeof token!=='string' || /[\r\n\0]/.test(token)) throw Error('Invalid Git credential');
  const paths=new Set();
  for(const repo of repos) {
    if(!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repo) || repo.split('/').some(x=>/^\.+$/.test(x))) throw Error('Invalid Git credential scope');
    for(const suffix of ['', '.git', '/info/lfs', '.git/info/lfs']) paths.add(repo+suffix);
  }
  const file=path.resolve(root,prefix+randomBytes(16).toString('hex'));
  const contents=[...paths].map(p=>`https://x-access-token:${encodeURIComponent(token)}@github.com/${p}\n`).join('');
  // Fixed helper command; the path is expanded as one quoted value, never
  // interpolated into a shell command. Clear inherited helpers first.
  const env={...options.env, MCP_GIT_STORE:file.replaceAll(path.sep,'/'),
    GIT_CONFIG_COUNT:'3', GIT_CONFIG_KEY_0:'credential.helper', GIT_CONFIG_VALUE_0:'',
    GIT_CONFIG_KEY_1:'credential.useHttpPath', GIT_CONFIG_VALUE_1:'true',
    GIT_CONFIG_KEY_2:'credential.https://github.com.helper', GIT_CONFIG_VALUE_2:'store --file="$MCP_GIT_STORE"'};
  const store={file,contents};
  active.add(file);
  try {
    if(!options.runAs) installStore(store);
    return await execute({...options,env,...(options.runAs ? {store} : {})});
  } finally {
    active.delete(file);
    removeStore(file);
  }
}
