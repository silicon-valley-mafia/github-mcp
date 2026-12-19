// Process claims shared by the file root (journal-file.mjs) and the drain (journal-drain.mjs).
// A claim is a file named <prefix><pid>-<OS start identity | unknown>-<unique>. The owner keeps
// its modification time fresh (heartbeat, every claimLeaseMs/4). A claim is stale when
//   - it is gone, or its pid does not exist, or
//   - the pid exists but the OS reports another start identity for it (pid reuse), or
//   - nothing can be said (identity unknown or not readable, malformed name) and the
//     heartbeat is older than the lease.
// A live claim is never stolen; callers create their own claim before they list the others.
import fs from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

export const claimLeaseMs=120000;
const run=promisify(execFile);
const hash = data => createHash('sha256').update(data).digest('hex');
const fail = code => { throw Object.assign(Error(code),{reason:code}); };
const stat = p => fs.lstat(p).catch(e => { if (e.code!=='ENOENT') throw e; });
async function regular(p) {
  const s=await stat(p);
  if (s && !s.isFile()) fail('unsafe_path');
  return s;
}

// Use the same OS identity source for owner and observer. No shell, and
// only validated numeric pids. A failed lookup falls back to the lease.
export async function identity(pid) {
  try {
    if (process.platform==='linux') {
      const text=await fs.readFile(`/proc/${pid}/stat`,'utf8');
      const ticks=text.slice(text.lastIndexOf(')')+2).split(' ')[19];
      return /^\d+$/.test(ticks) ? `linux${ticks}` : null;
    }
    const win=process.platform==='win32';
    if (win) {
      // Avoid cmdlet discovery and emulated Windows PowerShell startup on
      // ARM. A slow observer may defer to the lease; never infer death.
      const args=['-NoLogo','-NoProfile','-NonInteractive','-Command',
        `[System.Diagnostics.Process]::GetProcessById(${pid}).StartTime.ToUniversalTime().Ticks`];
      const opts={timeout:pid===process.pid?5000:30000,windowsHide:true};
      const {stdout}=await run('pwsh.exe',args,opts).catch(e=>{
        if (e.code!=='ENOENT') throw e;
        return run('powershell.exe',args,opts);
      });
      return /^\d+$/.test(stdout.trim()) ? `win${stdout.trim()}` : null;
    }
    const {stdout}=await run('/bin/ps',['-p',String(pid),'-o','lstart='],
      {timeout:5000,env:{...process.env,LC_ALL:'C',TZ:'UTC'}});
    if (stdout.trim()) return `ps${hash(stdout.trim())}`;
  } catch { /* OS query restricted or owner exited */ }
  return null;
}
export async function claimStale(file,name,prefix,leaseMs=claimLeaseMs) {
  const s=await regular(file);
  if (!s) return true;
  const m=name.startsWith(prefix) &&
    /^(\d+)-(linux\d+|win\d+|ps[a-f0-9]{64}|unknown|\d+)-[a-f0-9-]+$/.exec(name.slice(prefix.length));
  const pid=m ? Number(m[1]) : NaN;
  if (Number.isInteger(pid) && pid>0 && pid<=2147483647) {
    try { process.kill(pid,0); } catch (e) { if (e.code==='ESRCH') return true; }
    if (/^(linux|win|ps)/.test(m[2])) {
      const live=await identity(pid);
      if (live) return live!==m[2];
    }
  }
  const latest=await stat(file);
  return !latest || Date.now()-latest.mtimeMs>leaseMs;
}
