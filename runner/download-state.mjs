import fs from 'node:fs';
import path from 'node:path';
import { gitBlobSha, readRaw } from './aggregator.mjs';

// sha256sum ignores comment lines. Bind each index to its actual Git object,
// not just a count: a subsequently replaced sibling is not ours to delete.
export function checksum(name, digest, parts) {
  if (/[\r\n\\]/.test(name)) throw Error('unsupported checksum file name');
  return Buffer.from(`${digest}  ${name}\n` + parts.map((p,i)=>`# part${String(i+1).padStart(2,'0')} ${p.git}\n`).join(''));
}
export function rebuild(plan,target) {
  const quote = p => "'./" + p.split('/').pop().replaceAll("'", "'\\''") + "'";
  return `cat ${plan.files.map(f=>quote(f.path)).join(' ')} > ${quote(target)} && head -n 1 ${quote(plan.sha_file)} | sha256sum -c -`;
}
export async function splitInventory(gh,t,head) {
  const i=t.path.lastIndexOf('/'), dir=t.path.slice(0,i+1), name=t.path.slice(i+1);
  const url=`/repos/${t.owner}/${t.repo}/contents`+(dir?'/'+dir.slice(0,-1).split('/').map(encodeURIComponent).join('/'):'');
  const r=await gh('GET',url+'?ref='+encodeURIComponent(head),undefined,{allow:[404]});
  if(r.status===404) return {entries:[]};
  let listing = r.data;
  const incomplete = 'cannot verify all split siblings in destination directory';
  if (!Array.isArray(listing)) throw Error(incomplete);
  if (listing.length >= 1000) {
    // Contents caps directories at 1,000. Walk only the pinned path, one
    // non-recursive tree at a time; a partial listing cannot prove absence.
    const git = `/repos/${t.owner}/${t.repo}/git`;
    let sha = (await gh('GET', `${git}/commits/${head}`)).data?.tree?.sha;
    for (const component of dir.split('/')) {
      if (!/^[0-9a-f]{40}$/i.test(sha || '')) throw Error(incomplete);
      const tree = (await gh('GET', `${git}/trees/${sha}`)).data;
      if (!Array.isArray(tree?.tree) || tree.truncated !== false) throw Error(incomplete);
      if (!component) {
        listing = tree.tree.map(e => ({name:e.path, sha:e.sha, size:e.size,
          type:e.type === 'blob' && ['100644','100755'].includes(e.mode) ? 'file' : 'other'}));
        break;
      }
      sha = tree.tree.find(e => e.type === 'tree' && e.path === component)?.sha;
    }
  }
  const entries=listing.filter(e=>e.name.startsWith(name+'.part') && /^\d{2}$/.test(e.name.slice(name.length+5)));
  const m=listing.find(e=>e.name===name+'.parts.sha256');
  if(!entries.length || !m || m.type!=='file'||m.size>16384) return {entries};
  return {entries,manifest:(await readRaw(gh,t.owner,t.repo,t.path+'.parts.sha256',head)).toString('utf8')};
}
export function obsolete(target,count,{entries,manifest},overwrite) {
  const name=target.split('/').pop(), lines=(manifest||'').split('\n');
  const owned=new Map();
  if (/^[0-9a-f]{64}  /.test(lines[0]) && lines[0].slice(66)===name) {
    for (const line of lines.slice(1)) {
      const m=/^# part(\d{2}) ([0-9a-f]{40})$/.exec(line);
      if(m && Number(m[1])===owned.size+1) owned.set(Number(m[1]),m[2]);
      else if(line) throw Error('ambiguous split manifest');
    }
  }
  const result=[];
  for(const entry of entries) {
    const index=Number(entry.name.slice(-2));
    if(index>=1 && index<=count) continue;
    if(!overwrite || entry.type!=='file' || !entry.sha || owned.get(index)!==entry.sha)
      throw Error(`ambiguous split collision: ${entry.name}; verify and remove or rename it first`);
    result.push({path:target+entry.name.slice(name.length),delete:true});
  }
  return result.sort((a,b)=>a.path.localeCompare(b.path));
}
export const partIdentity=gitBlobSha;

// Local temp root only. ESRCH is the only evidence of a dead owner; a
// permission failure, live PID or reused PID must not authorize removal.
export function orphanScanner(root,stats,probe=pid=>process.kill(pid,0)) {
  let cursor;
  return function scan() {
    try {
      cursor ??= fs.opendirSync(root);
      for(let i=0;i<64;i++) {
        const e=cursor.readSync();
        if(!e){cursor.closeSync();cursor=null;break;}
        const m=/^job-([1-9]\d{0,8})-[a-f0-9]{24}$/.exec(e.name);
        if(!m || !e.isDirectory()) continue;
        try {probe(Number(m[1]));continue;} catch(err) {if(err.code!=='ESRCH') continue;}
        const d=path.join(root,e.name);
        try {
          // Never recursively delete an unknown subtree.
          fs.rmSync(path.join(d,'data'),{force:true});fs.rmdirSync(d);stats.recovered++;
        } catch {stats.cleanup_failures++;}
      }
    } catch(e) {try{cursor?.closeSync();}catch{} cursor=null;if(e.code!=='ENOENT') stats.cleanup_failures++;}
  };
}
