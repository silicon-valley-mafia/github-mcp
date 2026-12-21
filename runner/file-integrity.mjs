import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';

export function writeAll(fd,bytes,io=fs) {
  for(let offset=0;offset<bytes.length;) {
    const n=io.writeSync(fd,bytes,offset,bytes.length-offset,null);
    if(!Number.isInteger(n)||n<=0||n>bytes.length-offset) throw Error('short write: no valid progress');
    offset+=n;
  }
}
export function exactRange(file,offset,length,io=fs) {
  const buf=Buffer.alloc(length),fd=io.openSync(file,'r');
  try {
    for(let i=0;i<length;) {
      const n=io.readSync(fd,buf,i,length-i,offset+i);
      if(!Number.isInteger(n)||n<=0||n>length-i) throw Error('unexpected EOF in staged file');
      i+=n;
    }
    return buf;
  } finally {io.closeSync(fd);}
}
export function verifyStage(file,size,expected,io=fs) {
  if(io.statSync(file).size!==size) throw Error('staged length mismatch');
  const digest=createHash('sha256');
  for(let offset=0;offset<size;offset+=1048576) digest.update(exactRange(file,offset,Math.min(1048576,size-offset),io));
  if(digest.digest('hex')!==expected) throw Error('staged digest mismatch');
}
export function replacePiece(piece,bytes,io=fs) {
  const tmp=path.join(path.dirname(piece),'.chunk-'+randomUUID());
  const fd=io.openSync(tmp,'wx',0o600);
  try {
    try {writeAll(fd,bytes,io);} finally {io.closeSync(fd);}
    if(io.statSync(tmp).size!==bytes.length || !io.readFileSync(tmp).equals(bytes)) throw Error('chunk verification failed');
    io.renameSync(tmp,piece);
  } finally {try {io.rmSync(tmp,{force:true});} catch { /* not a numbered piece */ }}
}

// Only a definite rejection can re-enter the rebase loop. A failed response
// read, timeout or server error after issuing PATCH is not a rejection.
export async function publishRef(gh,base,branch,sha) {
  try {
    const r=await gh('PATCH',`${base}/git/refs/heads/${branch}`,{sha,force:false},{allow:[409,422]});
    if([200,409,422].includes(r?.status)) return r;
    throw Object.assign(Error('unexpected ref response'),{status:r?.status});
  } catch(error) {
    if(error?.status>=400 && error.status<500 && error.status!==408) throw error;
    try {
      const ref=await gh('GET',`${base}/git/ref/heads/${branch}`);
      const tip=ref.data.object.sha;
      if(tip===sha) return {status:200,tip};
      if(tip) {
        const cmp=await gh('GET',`${base}/compare/${sha}...${tip}`,undefined,{allow:[404]});
        if(cmp.status===200 && ['identical','ahead'].includes(cmp.data?.status)) return {status:200,tip};
      }
    } catch { /* a failed check cannot establish non-publication */ }
    throw Object.assign(Error(`OUTCOME_UNKNOWN: check branch history for commit ${sha} before retrying`),{outcome_unknown:true,commit:sha});
  }
}

// A fresh map belongs to one patch request, including the outer 404 retry.
export function checkPositions(first,path,edits,sha) {
  if(!first.has(path)) first.set(path,sha);
  if(first.get(path)!==sha && edits.some(e=>e.at_line!==undefined || (e.lines!==undefined && e.expect===undefined)))
    throw Error(`${path}: file changed during positional edit; re-read before retrying; nothing written`);
  // applyEdits checks each supplied lines expectation against this exact blob.
}
