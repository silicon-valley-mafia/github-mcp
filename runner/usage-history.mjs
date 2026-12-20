import { createHash } from 'node:crypto';
import { parseHistory } from '../worker/src/storage-roles.js';
import { inspectRollup, rollupOf, emptyRollup, mergeRollups } from './usage-rollup.mjs';

// Only split days need raw lines. Aggregate counters alone cannot distinguish
// a copied prefix from disjoint activity. Never return raw records to the UI.
export function combineFragments(day, fragments) {
  const seen=new Map(), events=[];
  let rates=emptyRollup(day);
  for(const {text,rollup} of fragments) {
    if(typeof text!=='string')throw Error('Missing audit provenance');
    const occurrences=new Map();let count=0;
    for(const line of text.split('\n')) {
      if(!line.trim())continue;
      const e=JSON.parse(line);
      if(e.tool==='-' && /^buffer_overflow_dropped_/.test(e.code))continue;
      if(!e.tool || !e.at?.startsWith(day+'T') || !Number.isFinite(Date.parse(e.at)))throw Error('Invalid audit record');
      count++;
      const hash=createHash('sha256').update(JSON.stringify(e,(_key,v)=>v && typeof v==='object' && !Array.isArray(v)
        ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v)).digest('hex');
      const n=(occurrences.get(hash)||0)+1;occurrences.set(hash,n);
      // For pre-ID logs retain the maximum multiplicity across copies, not
      // just one instance of repeated identical calls within a single log.
      const key=e.id!=null ? JSON.stringify(['id',e.id]) : e.inbox_stream && e.inbox_seq!=null ?
        JSON.stringify(['journal',e.inbox_stream,e.inbox_seq]) : `${hash}:${n}`;
      if(seen.has(key)) {
        if(seen.get(key)!==hash)throw Error('Conflicting audit identity');
        continue;
      }
      seen.set(key,hash);events.push(e);
    }
    if(count!==rollup.events)throw Error('Audit and usage counts disagree');
    if(rollup.rate)rates=mergeRollups(rates,{...emptyRollup(day),rate:rollup.rate});
  }
  return mergeRollups(rollupOf(day,events),rates);
}

// Bind each period to its own destination snapshot, including branch-specific
// listings. A concurrent rollover cannot change an in-flight period's sources.
export async function usageSnapshot(gh,env,live,usage,audit) {
  const current=env.AUDIT_LOG_REPO.trim();
  const configured=parseHistory('audit',env.AUDIT_LOG_REPOS_OLD,current);
  const role=live?await live.resolve('audit'):{repo:current,...configured};
  if(!role?.repo)throw Error('Audit role unavailable');
  const destinations=[],days=new Set();
  let incomplete=String(env.AUDIT_LOG_REPOS_OLD||'').split(/[\s,]+/).some(entry=>
    entry && entry.toLowerCase()!==current.toLowerCase() && !parseHistory('audit',entry).old.length);
  const history=role.old||[];
  // Fetch content from at most five prior repositories. For deeper history
  // use the branch tree only: it bounds affected days without reading logs.
  const unread=new Set();
  for(const [position,repo] of [role.repo,...history].entries()) {
    const indexOnly=position>5;
    let ref=(repo!==role.repo && (role.oldBranches?.[repo.toLowerCase()]||configured.oldBranches[repo.toLowerCase()]))||audit.branch;
    try {
      if(!ref)ref=(await gh('GET',`/repos/${repo}`)).data.default_branch;
      if(!ref)throw Error('Unknown branch');
    } catch {incomplete=true;continue;}
    const dest={repo,ref,index:new Map()};if(!indexOnly)destinations.push(dest);
    try {
      const {data}=await gh('GET',`/repos/${repo}/git/trees/${encodeURIComponent(ref+':'+usage.dir)}?recursive=1`);
      if(data?.truncated||!Array.isArray(data?.tree))throw Error('Incomplete usage tree');
      for(const entry of data.tree) {
        const match=/^\d{4}-\d{2}\/(\d{4}-\d{2}-\d{2})(\.rebuild)?\.json$/.exec(entry.path);
        if(!match)continue;
        days.add(match[1]);
        if(indexOnly){unread.add(match[1]);continue;}
        if(match[2]||!dest.index.has(match[1]))dest.index.set(match[1],match[2]?'rebuild':entry.sha||'listed');
      }
    } catch(e) {
      // A 404 for a subtree can also mean a lost branch or lost access.
      dest.index=null;
      if(e.status===404)try {
        const root=await gh('GET',`/repos/${repo}/git/trees/${encodeURIComponent(ref)}`);
        if(Array.isArray(root.data?.tree)&&!root.data.truncated&&!root.data.tree.some(x=>x.path===usage.dir.split('/')[0])){dest.index=new Map();continue;}
      } catch {}
      incomplete=true;
    }
  }
  async function read(dest,path) {
    const bytes=await gh('GET',`/repos/${dest.repo}/contents/${path}?ref=${encodeURIComponent(dest.ref)}`,undefined,{accept:'application/vnd.github.raw',raw:true});
    return new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  }
  return {days:[...days],incomplete,cacheKey:day=>JSON.stringify([unread.has(day),destinations.map(d=>[d.repo,d.ref,d.index?.get(day)])]),
    async readDay(day,today) {
      const parts=[],stem=`${day.slice(0,7)}/${day}`;
      let issue=unread.has(day)?'history_limit':incomplete?'unavailable':null;
      for(const dest of destinations) {
        const entry=dest.index?.get(day);
        if(entry==='rebuild'){issue='rebuild';continue;}
        if(dest.index&&!entry&&day!==today)continue;
        try {
          const parsed=inspectRollup(await read(dest,`${usage.dir}/${stem}.json`),day);
          if(parsed.status!=='valid'){issue=parsed.status;continue;}
          parts.push({dest,rollup:parsed.rollup});
        } catch(e){if(entry||e.status!==404)issue='unavailable';}
      }
      let rollup=parts[0]?.rollup||null;
      if(parts.length>1) {
        try {
          for(const part of parts)part.text=await read(part.dest,`${audit.dir}/${stem}.jsonl`);
          rollup=combineFragments(day,parts);
        } catch {issue='provenance';rollup=null;}
      }
      return {rollup,issue};
    }};
}
