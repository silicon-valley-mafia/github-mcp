// Standalone projection: callers retain the sealed batch until row 10 verifies and acknowledges it.
import {projectBytes,receiptPath,parseReceipt,verifyReceipt,frontier} from './journal-receipt.mjs';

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

// gh is the destination's own client, never the default tool pool. Use the same
// pinned head for the inventory and every contents read, including recovery.
export async function publishBatch(gh,batch){
  const {kind,repo_id,branch}=batch?.destination??{};
  if(kind!=='github' || !Number.isSafeInteger(repo_id) || repo_id<1 ||
    typeof branch!=='string' || !branch || branch.split('/').some(p=>!p || p.startsWith('.')) ||
    /[\x00-\x20\x7f~^:?*\\[]|\.\.|@\{/.test(branch))return halt('dest_mismatch');
  let projection;
  try{projection=projectBytes(batch);}catch{return halt('invalid_batch');}
  const {files,receipt,sink}=projection, marker=receiptPath(receipt), ref=encode(branch);
  let uncertain=false;
  try{
    // At most five attempted updates, plus a final read-only reconciliation.
    for(let attempt=0;attempt<=5;attempt++){
      let repo;
      try{repo=(await gh('GET',`/repositories/${repo_id}`)).data;}
      catch(e){if(e?.status===404)return halt('dest_mismatch');throw e;}
      if(repo?.id!==repo_id || repo.private!==true || typeof repo.full_name!=='string' ||
        !/^[\w-]+\/[\w.-]+$/.test(repo.full_name) || ['.','..'].includes(repo.full_name.split('/')[1]))return halt('dest_mismatch');
      const root='/repos/'+repo.full_name;
      const api=async(method,path,body)=>(await gh(method,root+path,body)).data;
      const head=oid((await api('GET','/git/ref/heads/'+ref))?.object?.sha);
      const base=oid((await api('GET','/git/commits/'+head))?.tree?.sha);
      const listing=await api('GET',`/git/trees/${base}?recursive=1`);
      if(listing?.truncated!==false || !Array.isArray(listing.tree))return retry('incomplete_tree');
      const entries=new Map(listing.tree.map(e=>[e.path,e]));
      if(entries.size!==listing.tree.length)return retry('incomplete_tree');
      // Do not turn a non-directory (including a symlink) into a subtree.
      for(const path of [marker,...files.keys()]){
        const parts=path.split('/');
        for(let i=1;i<parts.length;i++){
          const entry=entries.get(parts.slice(0,i).join('/'));
          if(entry && entry.type!=='tree')return divergent();
        }
      }
      const status=frontier(entries.keys(),receipt);
      if(status==='divergent')return divergent();
      const read=async path=>{
        const entry=entries.get(path);
        if(!entry)return null;
        if(entry.type!=='blob' || entry.mode!=='100644')return false;
        try{return Buffer.from(await gh('GET',`${root}/contents/${encode(path)}?ref=${head}`,undefined,
          {raw:true,accept:'application/vnd.github.raw'}));}
        catch(e){if(e.status===404)return false;throw e;}
      };
      if(status==='present'){
        const raw=await read(marker);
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
        updates.set(path,old?.length?Buffer.concat([old,old.at(-1)===10?Buffer.alloc(0):Buffer.from('\n'),part]):part);
      }
      updates.set(marker,Buffer.from(JSON.stringify(receipt)+'\n'));
      // Recheck the resolved name immediately before writing; never repurpose a recycled name.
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
        if(e?.status===409 || e?.status===422)continue;
        if(e?.status && e.status<500 && e.status!==408)throw e;
        uncertain=true;
      }
    }
  }catch(e){
    if(['invalid_destination','not_private','private_unknown','dest_mismatch'].includes(e?.code))return halt('dest_mismatch');
    if(e?.status===401 || e?.status===403)return halt(`http_${e.status}`);
    return retry('github_request_failed');
  }
}
