// Process claims shared by the file root (journal-file.mjs) and the drain (journal-drain.mjs).
// Unique claims carry a boot/namespace digest or a lease-only tag. An expired
// heartbeat (>120 s) or confirmed local process death permits takeover.
// A different or unknown boot never authorizes a local PID check.
import {renameSync,unlinkSync} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {hostname} from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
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
// An unidentifiable boot is deliberately lease-only. Linux containers may
// share a boot ID but not a PID namespace. Use a digest, never log host IDs.
let scopePromise;
async function scope() {
  try {
    let boot;
    if (process.platform==='linux') {
      const id=(await fs.readFile('/proc/sys/kernel/random/boot_id','utf8')).trim();
      if (!/^[a-f0-9-]{36}$/.test(id)) return null;
      boot=id+':'+await fs.readlink('/proc/self/ns/pid');
    } else if (process.platform==='darwin') {
      const {stdout}=await run('/usr/sbin/sysctl',['-n','kern.boottime'],{timeout:5000});
      boot=/sec\s*=\s*(\d+)/.exec(stdout)?.[1];
    } else if (process.platform==='win32') {
      const args=['-NoLogo','-NoProfile','-NonInteractive','-Command',
        '(Get-CimInstance -ClassName Win32_OperatingSystem -ErrorAction Stop).LastBootUpTime.ToUniversalTime().Ticks'];
      const opts={timeout:30000,windowsHide:true};
      const {stdout}=await run('pwsh.exe',args,opts).catch(e=>{
        if(e.code!=='ENOENT') throw e;
        return run('powershell.exe',args,opts);
      });
      if (/^\d+$/.test(stdout.trim())) boot=stdout.trim();
    }
    return boot ? hash(JSON.stringify([process.platform,hostname(),boot])) : null;
  } catch { return null; }
}
export const claimScope=()=>scopePromise??=scope();
export async function scopedClaimName(prefix,pid,start,unique,env=process.env) {
  const tag=env.MCP_JOURNAL_CLAIM_MODE==='lease' ? null : await claimScope();
  return `${prefix}${pid}-${start??'unknown'}-${unique}.b${tag??'lease'}`;
}
// A claim name is never recycled by another owner. Rename elects a winner; only
// the process that actually removes it emits the sanitized takeover line.
export async function reapClaim(file,name,prefix,leaseMs,env,log) {
  if (!await claimStale(file,name,prefix,leaseMs,env)) return false;
  const tomb=path.join(path.dirname(file),`.mcp-${randomUUID()}.tmp`);
  // Keep the rare rename/remove pair in one event-loop turn. Another
  // process can still win the rename; missing names are not audit events.
  try {
    renameSync(file,tomb);
    unlinkSync(tomb);
  } catch(e) { if(e.code==='ENOENT') return true; throw e; }
  log('journal claim: stale claim removed');
  return true;
}
export async function claimStale(file,name,prefix,leaseMs=claimLeaseMs,env=process.env) {
  const s=await regular(file);
  if (!s) return true;
  const m=name.startsWith(prefix) &&
    /^(\d+)-(linux\d+|win\d+|ps[a-f0-9]{64}|unknown|\d+)-[a-f0-9-]+\.b([a-f0-9]{64}|lease)$/.exec(name.slice(prefix.length));
  const pid=m ? Number(m[1]) : NaN;
  if (Number.isInteger(pid) && pid>0 && pid<=2147483647 &&
      env.MCP_JOURNAL_CLAIM_MODE!=='lease' && m[3]!=='lease' && m[3]===await claimScope()) {
    try { process.kill(pid,0); } catch (e) { if (e.code==='ESRCH') return true; }
    if (/^(linux|win|ps)/.test(m[2])) {
      const live=await identity(pid);
      if (live && live!==m[2]) return true;
    }
  }
  const latest=await stat(file);
  return !latest || Date.now()-latest.mtimeMs>leaseMs;
}
