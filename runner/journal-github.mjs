// Standalone projection: callers retain the sealed batch until row 10 verifies and acknowledges it.
import {daySeparator,projectBytes,receiptPath,parseReceipt,verifyReceipt,frontier,shardedReceiptPath,checkpointPath,
  buildCheckpoint,parseCheckpoint} from './journal-receipt.mjs';

const halt=code=>({state:'halted',code});
const retry=code=>({state:'retry',code});
const divergent=()=>halt('receipt_divergent');
const success=(state,commit_sha)=>({state,code:state,commit_sha});
const encode=s=>s.split('/').map(encodeURIComponent).join('/');
function oid(s){
  if(typeof s!=='string' || !/^[0-9a-f]{40}$/.test(s))throw Error('invalid_git_reply');
  return s;
}
function contains(data,part){
  for(let i=data.indexOf(part);i>=0;i=data.indexOf(part,i+1))if(i===0 || data[i-1]===10)return true;
  return false;
}

const oversized=Symbol('legacy_inventory_limit');
const legacyLimit=8192;
const incomplete=Symbol('incomplete'),unsafe=Symbol('unsafe');
const permanent=new Set(['http_401','http_403','http_404','missing_token','invalid_auth','invalid_branch',
  'app_key','app_config','app_installation','app_scope','app_grant','sink_off']);
function refusal(e){
  // Throttling is transient and the request was not applied: never a halt, never uncertain.
  if(e?.code==='rate_limited')return {...retry('rate_limited'),
    ...(Number.isSafeInteger(e.retry_after) && e.retry_after>=0?{retry_after:Math.min(e.retry_after,3600)}:{})};
  if(['invalid_destination','not_private','private_unknown','dest_mismatch'].includes(e?.code))return halt('dest_mismatch');
  if(permanent.has(e?.code))return halt(e.code);
  if([401,403,404].includes(e?.status))return halt(`http_${e.status}`);
}

// Cache only within this head. Missing directories are empty; incomplete ones never are.
function walker(api,base){
  const cache=new Map();
  return async (dir,limit=Infinity)=>{
    let sha=base;
    for(const part of [...dir.split('/'),null]){
      if(!cache.has(sha)){
        const listing=await api('GET','/git/trees/'+sha);
        if(listing?.truncated!==false || !Array.isArray(listing.tree))throw incomplete;
        // Git trees have no page cursor. Bound the complete, nonrecursive
        // leaf before allocating the directory index. Never trust a prefix.
        if(part===null && listing.tree.length>limit)throw oversized;
        const map=new Map();
        for(const e of listing.tree){
          if(!e || typeof e.path!=='string' || !e.path || e.path.includes('/') || map.has(e.path))throw incomplete;
          map.set(e.path,e);
        }
        cache.set(sha,map);
      }
      const entries=cache.get(sha);
      if(part===null){if(entries.size>limit)throw oversized;return entries;}
      const child=entries.get(part);
      if(!child)return new Map();
      if(child.type!=='tree' || child.mode!=='040000')throw unsafe;
      sha=oid(child.sha);
    }
  };
}

// After reconciliation commit_sha is the head proving publication, not necessarily
// the commit that introduced the receipt.
// gh is the destination's own client, never the default tool pool. Use the same
// pinned head for the inventory and every contents read, including recovery.
export async function publishBatch(gh,batch){
  const {kind,repo_id,branch}=batch?.destination??{};
  if(kind!=='github' || !Number.isSafeInteger(repo_id) || repo_id<1 ||
    typeof branch!=='string' || !branch || branch.split('/').some(p=>!p || p.startsWith('.')) ||
    /[\x00-\x20\x7f~^:?*\\[]|\.\.|@\{/.test(branch))return halt('dest_mismatch');
  let projection;
  try{projection=projectBytes(batch);}catch{return halt('invalid_batch');}
  // New receipts go to the sharded path; flat is the legacy layout (read only).
  const {files,receipt,sink}=projection, marker=shardedReceiptPath(receipt), flat=receiptPath(receipt), ref=encode(branch);
  const checkpoint=checkpointPath(receipt.stream);
  let uncertain=false;
  try{
    // At most five attempted updates, plus a final read-only reconciliation.
    for(let attempt=0;attempt<=5;attempt++){
      let repo;
      try{repo=(await gh('GET',`/repositories/${repo_id}`)).data;}
      catch(e){if(e?.status===404 || e?.code==='http_404')return halt('dest_mismatch');throw e;}
      if(repo?.id!==repo_id || repo.private!==true || typeof repo.full_name!=='string' ||
        !/^[\w-]+\/[\w.-]+$/.test(repo.full_name) || ['.','..'].includes(repo.full_name.split('/')[1]))return halt('dest_mismatch');
      const root='/repositories/'+repo_id;
      const api=async(method,path,body)=>(await gh(method,root+path,body)).data;
      const head=oid((await api('GET','/git/ref/heads/'+ref))?.object?.sha);
      const base=oid((await api('GET','/git/commits/'+head))?.tree?.sha);
      const directory=walker(api,base),folder=flat.slice(0,flat.lastIndexOf('/'));
      // One file at the pinned head, without listing its folder. null = not there.
      const fetchFile=async path=>{
        try{return Buffer.from(await gh('GET',`${root}/contents/${encode(path)}?ref=${head}`,undefined,
          {raw:true,accept:'application/vnd.github.raw'}));}
        catch(e){if(e?.status===404 || e?.code==='http_404')return null;throw e;}
      };
      const read=async path=>{
        const slash=path.lastIndexOf('/');
        const entry=(await directory(path.slice(0,slash))).get(path.slice(slash+1));
        if(!entry)return null;
        if(entry.type!=='blob' || entry.mode!=='100644')return false;
        return await fetchFile(path)??false;
      };
      // The checkpoint decides. Only a stream without one (new, or the legacy flat layout)
      // is listed, once: its first publication from here writes the checkpoint.
      const saved=await fetchFile(checkpoint);
      let status,raw,count;
      if(saved){
        const at=parseCheckpoint(saved);
        if(!at)return divergent();
        count=at.receipts;
        if(receipt.last<=at.through){
          raw=await fetchFile(marker)??await fetchFile(flat);
          if(!raw || (receipt.last===at.through && at.sha256!==receipt.sha256))return divergent();
          status='present';
        }else if(receipt.first===at.through+1){
          // A checkpoint that was set back (bad restore, edit) must not append the rows again:
          // the receipt itself is asked for, by its exact path.
          raw=await fetchFile(marker);
          status=raw?'present':'new';
        }
        else return divergent();
      }else{
        const receipts=await directory(folder,legacyLimit);
        for(const e of receipts.values())if(e.type!=='blob'||e.mode!=='100644')return divergent();
        function* flatPaths(){for(const name of receipts.keys())yield folder+'/'+name;}
        status=frontier(flatPaths(),receipt);
        if(status==='divergent')return divergent();
        count=receipts.size;
        if(status==='present')raw=await read(flat);
      }
      if(status==='present'){
        if(!raw || !verifyReceipt(parseReceipt(raw),receipt))return divergent();
        for(const [path,part] of files){
          const current=await read(path);
          if(!current || !(sink==='tail'?current.equals(part):contains(current,part)))return divergent();
        }
        return success(uncertain?'published':'already_published',head);
      }
      if(attempt===5)return retry('retry_exhausted');
      const updates=new Map();
      for(const [path,part] of files){
        const old=await read(path);
        if(old===false || (sink==='tail' && old!==null))return divergent();
        updates.set(path,old?.length?Buffer.concat([old,daySeparator(old.at(-1)),part]):part);
      }
      updates.set(marker,Buffer.from(JSON.stringify(receipt)+'\n'));
      updates.set(checkpoint,Buffer.from(JSON.stringify(buildCheckpoint(
        {through:receipt.last,sha256:receipt.sha256,receipts:count+1}))+'\n'));
      // Recheck privacy without ever addressing the repository by its mutable name.
      const named=await api('GET','');
      if(named?.id!==repo_id || named.private!==true)return halt('dest_mismatch');
      const tree=[];
      for(const [path,bytes] of updates){
        const blob=await api('POST','/git/blobs',{encoding:'base64',content:bytes.toString('base64')});
        tree.push({path,mode:'100644',type:'blob',sha:oid(blob?.sha)});
      }
      const next=await api('POST','/git/trees',{base_tree:base,tree});
      const commit=await api('POST','/git/commits',{tree:oid(next?.sha),parents:[head],
        message:`journal ${receipt.stream}/${receipt.first}-${receipt.last}`});
      const sha=oid(commit?.sha);
      try{
        const result=await api('PATCH','/git/refs/heads/'+ref,{sha,force:false});
        if(result?.object?.sha===sha)return success('published',sha);
        uncertain=true;
      }catch(e){
        if(refusal(e))throw e;
        if(e?.status===409 || e?.status===422)continue;
        if(e?.status && e.status<500 && e.status!==408)throw e;
        uncertain=true;
      }
    }
  }catch(e){
    if(e===unsafe)return divergent();
    if(e===oversized)return halt('legacy_inventory_limit');
    if(e===incomplete)return retry('incomplete_tree');
    return refusal(e)??retry('github_request_failed');
  }
}
