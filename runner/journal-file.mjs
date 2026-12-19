// One private, local filesystem root. Acquire a process claim before checking
// a per-stream intent. Existing days append in place; only new days use
// rename. Once the pre-tail is verified, an uncommitted suffix may be torn
// or zero-filled. Sync data and offsets, link receipt, replace frontier,
// then unlink intent. No ack here. Windows lacks portable directory fsync.
import fs from 'node:fs/promises';
import {realpathSync,lstatSync} from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {identity,reapClaim,scopedClaimName} from './journal-claim.mjs';
import {projectBytes,receiptPath,parseReceipt,verifyReceipt,daySeparator,frontier} from './journal-receipt.mjs';

const chunk = 65536;
const hash = data => createHash('sha256').update(data).digest('hex');
const json = x => JSON.stringify(x)+'\n';
const halt = code => ({state:'halted',code});
const retry = code => ({state:'retry',code});
const fail = code => { throw Object.assign(Error(code),{reason:code}); };
const match = ok => { if (!ok) fail('receipt_divergent'); };
const stat = p => fs.lstat(p).catch(e => { if (e.code!=='ENOENT') throw e; });
const ignoreGone = e => { if (e.code!=='ENOENT') throw e; };
const nonce=randomUUID();
const active=new Set();
const retained=new Map();
const leaseMs=120000;
const rootKey = p => process.platform==='win32' ? p.toLowerCase() : p;

// Persist this result with the stream, not a freshly resolved path on retry.
export function bindFileRoot(dir) {
  const p = path.resolve(dir);
  if (!lstatSync(p).isDirectory()) fail('unsafe_path');
  return {kind:'file',path:p,realPath:realpathSync.native(p)};
}

function classify(e) {
  if (e.reason==='root_locked') return retry(e.reason);
  if (e.reason) return halt(e.reason);
  if (e instanceof SyntaxError) return halt('receipt_divergent');
  switch (e.code) {
    case 'ENOSPC': case 'EDQUOT': return retry('disk_full');
    case 'EROFS': return halt('read_only');
    case 'EACCES': return halt('access_denied');
    case 'EPERM':
      if (e.syscall==='link') return halt('fs_unsupported');
      return process.platform==='win32' && ['open','rename','unlink','write','ftruncate'].includes(e.syscall)
        ? retry('file_io') : halt('access_denied');
    case 'ENOSYS': case 'ENOTSUP': case 'EOPNOTSUPP': case 'EXDEV': return halt('fs_unsupported');
    case 'EBUSY': case 'EAGAIN': case 'EINTR': case 'EMFILE': case 'ENFILE':
    case 'ENOENT': case 'EEXIST': case 'EIO': return retry('file_io');
    default: return halt('file_io');
  }
}

async function syncDir(dir) {
  if (process.platform==='win32') return;
  const h=await fs.open(dir,'r');
  try { await h.sync(); } finally { await h.close(); }
}

// OS start identity and the stale rule live in journal-claim.mjs (shared with the drain).
let ownIdentity;

// Create before listing, never steal a shared pathname. A failed unlink
// retains this exact claim for reuse; a new acquisition gets a fresh name.
// The in-memory guard covers reentry; worker isolates have different nonces.
async function locked(root,point,work,env,log) {
  const key=rootKey(root);
  if (active.has(key)) fail('root_locked');
  active.add(key);
  let claim,beat,handle;
  try {
    const start=env.MCP_JOURNAL_CLAIM_MODE==='lease'?null:await (ownIdentity??=identity(process.pid));
    const old=retained.get(key);
    if (old && await regular(old)) {
      claim=old;
      handle=await fs.open(claim,'r+');
    } else {
      const file=path.join(root,await scopedClaimName('.mcp-lock-',process.pid,start,`${nonce}-${randomUUID()}`,env));
      handle=await fs.open(file,'wx+',0o600);
      claim=file;
    }
    const pulse=()=>{ const now=new Date(); return handle.utimes(now,now); };
    await pulse();
    beat=setInterval(()=>pulse().catch(()=>{}),leaseMs/4);
    beat.unref();
    for (const other of await fs.readdir(root)) {
      if (other===path.basename(claim) || !other.startsWith('.mcp-lock-')) continue;
      const file=path.join(root,other);
      if (!await reapClaim(file,other,'.mcp-lock-',leaseMs,env,log)) fail('root_locked');
    }
    if (!await stat(claim)) fail('root_locked');
    return await work(async()=>{ if (!await stat(claim)) fail('root_locked'); });
  } finally {
    clearInterval(beat);
    try {
      if (claim) {
        retained.set(key,claim);
        await handle?.close();
        point('before-unlock',claim);
        await fs.unlink(claim).catch(ignoreGone);
        retained.delete(key);
      }
    } finally { active.delete(key); }
  }
}

// Resolve ancestors only at binding. Refuse links below the canonical root.
async function regular(p) {
  const s=await stat(p);
  if (s && !s.isFile()) fail('unsafe_path');
  return s;
}
async function parents(root,p,create=false) {
  let dir=root;
  for (const part of path.relative(root,path.dirname(p)).split(path.sep).filter(Boolean)) {
    if (part==='..') fail('unsafe_path');
    const parent=dir;
    dir=path.join(dir,part);
    const s=await stat(dir);
    if (s && !s.isDirectory()) fail('unsafe_path');
    if (!s) {
      if (!create) return false;
      await fs.mkdir(dir,{mode:0o700});
      await syncDir(parent);
    }
  }
  return true;
}

async function atomic(ctx,p,data,kind,replace=false) {
  const {root,point}=ctx;
  await parents(root,p,true);
  const dir=path.dirname(p);
  const tmp=path.join(root,`.mcp-${randomUUID()}.tmp`);
  const h=await fs.open(tmp,'wx',0o600);
  try {
    try { await h.writeFile(data); await h.sync(); } finally { await h.close(); }
    point(`${kind}-temp`,p);
    await ctx.assertHeld?.();
    if (replace) await fs.rename(tmp,p);
    else await fs.link(tmp,p);
    point(`${kind}-${replace?'rename':'link'}`,p);
    await syncDir(dir);
  } finally { await fs.unlink(tmp).catch(ignoreGone); }
}

async function slice(p,pos,len,point) {
  if (!len) return Buffer.alloc(0);
  const h=await fs.open(p,'r');
  try {
    const buf=Buffer.alloc(len);
    let n=0;
    while (n<len) {
      const {bytesRead}=await h.read(buf,n,len-n,pos+n);
      match(bytesRead);
      n+=bytesRead;
      point('read',p,bytesRead);
    }
    return buf;
  } finally { await h.close(); }
}

// Header: 8-byte directory stamp. One slot per sequence (unused slots
// padded); bind each used offset to its receipt and day. A missing, short
// or corrupt committed slot halts receipt_divergent, never guess or rebuild
// offsets from repeated JSONL. The stamp is only a listing cache hint.
const slot=40;
const indexEnd=seq=>8+slot*seq;
function checksum(receipt,rel,offset) {
  return Buffer.from(hash(json([receipt.stream,receipt.first,receipt.sha256,rel,offset])),'hex');
}
async function writeAt(p,pos,buf) {
  const h=await fs.open(p,await regular(p)?'r+':'wx+',0o600);
  try {
    let n=0;
    while (n<buf.length) {
      const {bytesWritten}=await h.write(buf,n,buf.length-n,pos+n);
      match(bytesWritten);
      n+=bytesWritten;
    }
    await h.sync();
  } finally { await h.close(); }
}
const stamp=async dir => {
  const buf=Buffer.alloc(8);
  buf.writeBigInt64LE((await fs.stat(dir,{bigint:true})).mtimeNs);
  return buf;
};

async function inspect(ctx,rel,bytes,saved,offset) {
  const {root,point,tail,published}=ctx;
  const p=path.join(root,rel);
  await parents(root,p);
  const s=await regular(p);
  const size=s?.size??0;
  if (published) {
    match(s && Number.isSafeInteger(offset) && offset>=0 && size>=offset+bytes.length);
    match(!tail || (offset===0 && size===bytes.length));
    if (offset) match((await slice(p,offset-1,1,point))[0]===10);
    match(hash(await slice(p,offset,bytes.length,point))===hash(bytes));
    return;
  }
  const pre=saved?saved.size:size;
  match(Number.isSafeInteger(pre) && pre>=0 && pre<=size);
  if (tail) match(!pre && (saved || !s));
  const n=Math.min(pre,4096);
  const end=await slice(p,pre-n,n,point);
  const sep=daySeparator(end.at(-1));
  const data=Buffer.concat([sep,bytes]);
  const base={day:rel,size:pre,tailHash:hash(end),appendSha:hash(data),length:data.length,fresh:saved?saved.fresh:!s};
  if (saved) {
    match(typeof saved.fresh==='boolean' && json({...saved,shared:undefined})===json(base));
    match(saved.fresh ? pre===0 : !!s);
    if (saved.shared) base.shared=true;
  }
  const length=size-pre;
  const complete=(length===data.length || (base.shared && length>data.length)) &&
    hash(await slice(p,pre,data.length,point))===base.appendSha;
  if (base.shared || (tail && s)) match(complete);
  return {base,p,data,complete,offset:pre+sep.length};
}

// Rotated streams can share a day. Before appending behind another stream,
// protect its complete span, or roll back its interrupted append and release
// that target to rebase on retry. Persist the handoff BEFORE writing new data.
// A damaged pre-tail is never truncated. Unrelated targets need no handoff.
async function shareDays(ctx,paths,stream) {
  const {root,point}=ctx;
  for (const name of await fs.readdir(root)) {
    const id=/^\.mcp-pending-([a-f0-9]{32})\.json$/.exec(name)?.[1];
    if (!id || id===stream) continue;
    const file=path.join(root,name);
    if (!(await stat(file))?.isFile()) continue;
    let other;
    try { other=JSON.parse(await fs.readFile(file,'utf8')); }
    catch (e) { if (e instanceof SyntaxError) continue; throw e; }
    if (!Array.isArray(other?.bases) || other.receipt?.stream!==id ||
        !parseReceipt(Buffer.from(json(other.receipt)))) continue;
    if (!other.bases.some(b=>paths.includes(b?.day) && !b.shared && !b.released)) continue;
    const marker=path.join(root,receiptPath(other.receipt));
    if (await parents(root,marker) && await stat(marker)) continue;
    let changed=false;
    for (const b of other.bases) {
      if (!paths.includes(b?.day) || !other.receipt.paths.includes(b.day) || b.shared || b.released) continue;
      const p=path.join(root,b.day);
      await parents(root,p);
      const s=await regular(p);
      const size=s?.size??0;
      if (!Number.isSafeInteger(b.size) || b.size<0 || size<b.size ||
          !Number.isSafeInteger(b.length) || b.length<=0) continue;
      const n=Math.min(4096,b.size);
      if (hash(await slice(p,b.size-n,n,point))!==b.tailHash) continue;
      if (size-b.size===b.length && hash(await slice(p,b.size,b.length,point))===b.appendSha) {
        b.shared=true;
      } else {
        if (size>b.size) {
          const h=await fs.open(p,'r+');
          try { await h.truncate(b.size); await h.sync(); } finally { await h.close(); }
        }
        b.released=true;
      }
      changed=true;
    }
    if (changed) await atomic(ctx,file,json(other),'handoff',true);
  }
}

async function apply(ctx,{base,p,data,complete}) {
  const {root,point,tail}=ctx;
  if (base.fresh && !complete && !await regular(p)) {
    await atomic(ctx,p,data,tail?'segment':'day',!tail);
    return;
  }
  const h=await fs.open(p,'r+');
  try {
    if (!complete) {
      await ctx.assertHeld();
      await h.truncate(base.size);
      let n=0;
      while (n<data.length) {
        const len=n?data.length-n:Math.ceil(data.length/2);
        await ctx.assertHeld();
        const {bytesWritten}=await h.write(data,n,len,base.size+n);
        match(bytesWritten);
        n+=bytesWritten;
        point('write',p,bytesWritten);
        if (n<data.length) point('mid-append',p);
      }
    }
    await h.sync();
  } finally { await h.close(); }
  if (base.fresh) await syncDir(path.dirname(p));
}

async function project(ctx,{files,receipt},state) {
  const {root,point}=ctx;
  const {first,last,stream,sha256,paths}=receipt;
  const marker=path.join(root,receiptPath(receipt));
  const dir=path.dirname(marker);
  const checkpoint=path.join(dir,'frontier.json');
  const index=path.join(dir,'offsets.bin');
  const intent=path.join(root,`.mcp-pending-${stream}.json`);
  const exists=await parents(root,marker);
  const hasIntent=await regular(intent);
  const pending=hasIntent ? JSON.parse(await fs.readFile(intent,'utf8')) : null;
  if (hasIntent) match(pending && parseReceipt(Buffer.from(json(pending.receipt))));
  if (pending) {
    match(verifyReceipt(pending.receipt,receipt) && Array.isArray(pending.bases) &&
      pending.bases.length===paths.length && pending.bases.every(Boolean));
  }
  const hasFrontier=await regular(checkpoint);
  const f=hasFrontier?JSON.parse(await fs.readFile(checkpoint,'utf8')):null;
  if (hasFrontier) match(f && Object.keys(f).sort().join()==='count,sha,through');
  const through=f?.through??0;
  if (f) match(Number.isSafeInteger(through) && through>0 && Number.isSafeInteger(f.count) &&
    f.count>0 && f.count<=through && /^[a-f0-9]{64}$/.test(f.sha));
  const published=!!await regular(marker);
  ctx.published=published;
  const indexed=await regular(index);
  if (f) match(indexed && indexed.size>=indexEnd(through));
  // Only an outstanding stream intent can be beyond the committed frontier.
  // Normal lookups probe the exact receipt, never enumerate historical names.
  // Reconcile an external directory change or interrupted metadata update.
  if (exists && (!f || !indexed || indexed.size<8 ||
      !(await slice(index,0,8,point)).equals(await stamp(dir)))) {
    point('rescan',dir);
    const names=(await fs.readdir(dir)).filter(n=>n!=='frontier.json' && n!=='offsets.bin');
    const ranges=names.map(n=>`.mcp-receipts/v1/${stream}/${n}`);
    match(frontier(ranges,receipt)===(published?'present':'new'));
    match(names.length===(f?.count??0)+Number(published && last>through));
  }
  match(last<=through ? published : first===through+1 && (!published || pending));
  if (last===through) match(f.sha===sha256);
  if (published) match(verifyReceipt(parseReceipt(await fs.readFile(marker)),receipt) && indexed);
  else match(state==='sealed');
  const pos=indexEnd(first-1);
  if (published) match(indexed.size>=indexEnd(last));
  if (!published && !ctx.tail) await shareDays(ctx,paths,stream);
  const span=slot*(last-first+1);
  const offsets=published ? await slice(index,pos,span,point) : Buffer.alloc(span);
  if (published) match(offsets.subarray(slot*paths.length).every(byte=>byte===0));
  const targets=[];
  for (const [i,rel] of paths.entries()) {
    const saved=pending?.bases[i];
    const offset=offsets.readDoubleLE(i*slot);
    if (published) match(offsets.subarray(i*slot+8,(i+1)*slot).equals(checksum(receipt,rel,offset)));
    const t=await inspect(ctx,rel,files.get(rel),saved?.released?null:saved,offset);
    if (!published) {
      targets.push(t);
      offsets.writeDoubleLE(t.offset,i*slot);
      checksum(receipt,rel,t.offset).copy(offsets,i*slot+8);
    }
  }
  if (!published) {
    if (!pending || pending.bases.some(b=>b.released))
      await atomic(ctx,intent,json({receipt,bases:targets.map(t=>t.base)}),'intent',!!pending);
    else await syncDir(root);
    for (const t of targets) {
      await ctx.assertHeld();
      await apply(ctx,t);
      point('after-target',t.p);
    }
    await parents(root,marker,true);
    await ctx.assertHeld();
    await writeAt(index,pos,offsets);
    point('before-receipt',marker);
    await atomic(ctx,marker,json(receipt),'receipt');
  } else if (pending) await syncDir(dir);
  if (last>through) {
    await atomic(ctx,checkpoint,json({through:last,sha:sha256,count:(f?.count??0)+1}),'frontier',true);
  }
  if (!published || pending) {
    await syncDir(dir);
    await writeAt(index,0,await stamp(dir));
    await fs.unlink(intent);
    await syncDir(root);
  }
  const result=published?'already_published':'published';
  return {state:result,code:result};
}

// Only the drain enrolls roots. The marker is the last durable step, never
// a substitute for proving the contents of an existing legacy directory.
const ownerName='.mcp-drain-owner', ownerBytes='github-mcp-file-v1\n';
const legacy='LEGACY_ROOT_UNMIGRATED';
const requireEvidence=ok=>{ if (!ok) fail(legacy); };
async function owned(root) {
  const file=path.join(root,ownerName);
  if (!await regular(file)) return false;
  requireEvidence((await fs.readFile(file,'utf8'))===ownerBytes);
  return true;
}
const scratch=n=>/^\.mcp-(?:lock-.+|[a-f0-9-]{36}\.tmp)$/.test(n);
async function enroll(ctx) {
  if (await owned(ctx.root)) return;
  const names=await fs.readdir(ctx.root);
  if (names.some(n=>n.startsWith('.mcp-legacy-'))) fail('root_locked');
  requireEvidence(names.every(scratch));
  await atomic(ctx,path.join(ctx.root,ownerName),ownerBytes,'owner');
}

// Explicit offline migration, one stream only. Exact sequence order plus full
// file coverage is required. Never search a day for a matching repeated line.
// A crash can leave only an exact prefix of the derived metadata; rerunning
// revalidates the evidence and never replaces an existing divergent file.
export async function migrateFileRoot(dir,batches,{env=process.env,point=()=>{},log=()=>{}}={}) {
  if (env.MCP_JOURNAL_DRAIN_TEST!=='1') return halt('migration_disabled');
  try {
    const root=bindFileRoot(dir).realPath;
    return await locked(root,point,async(assertHeld)=>{
      if (await owned(root)) return {state:'already_migrated',code:'already_migrated'};
      requireEvidence(Array.isArray(batches) && batches.length>0);
      const ctx={root,point,assertHeld}, sizes=new Map(), expected=new Set(), parts=[Buffer.alloc(8)];
      let through=0, sha, stream;
      for (const batch of batches) {
        let projection;
        try { projection=projectBytes(batch); } catch { fail(legacy); }
        const {receipt:r,files}=projection;
        stream??=r.stream;
        const d=batch.destination;
        requireEvidence(d?.kind==='file' && typeof d.path==='string' && path.isAbsolute(d.path) &&
          rootKey(bindFileRoot(d.path).realPath)===rootKey(root) &&
          (d.realPath===undefined || rootKey(d.realPath)===rootKey(root)) &&
          r.stream===stream && r.first===through+1 && batch.id===`${stream}/${r.first}-${r.last}`);
        const marker=receiptPath(r), file=path.join(root,marker);
        requireEvidence(await parents(root,file) && await regular(file) && verifyReceipt(parseReceipt(await fs.readFile(file)),r));
        expected.add(marker);
        const offsets=Buffer.alloc(slot*(r.last-r.first+1));
        for (const [i,rel] of r.paths.entries()) {
          const p=path.join(root,rel), start=sizes.get(rel)??0, data=files.get(rel);
          requireEvidence(await parents(root,p) && await regular(p));
          requireEvidence((await slice(p,start,data.length,point)).equals(data));
          offsets.writeDoubleLE(start,i*slot);
          checksum(r,rel,start).copy(offsets,i*slot+8);
          sizes.set(rel,start+data.length); expected.add(rel);
        }
        through=r.last; sha=r.sha256; parts.push(offsets);
      }
      for (const [rel,size] of sizes) requireEvidence((await regular(path.join(root,rel)))?.size===size);
      const folder=`.mcp-receipts/v1/${stream}/`;
      const metadata=new Map([[folder+'offsets.bin',Buffer.concat(parts)],
        [folder+'frontier.json',Buffer.from(json({through,sha,count:batches.length}))]]);
      const missing=new Map(metadata);
      async function walk(prefix='') {
        for (const entry of await fs.readdir(path.join(root,prefix),{withFileTypes:true})) {
          const rel=prefix+entry.name;
          if (!prefix && scratch(rel) && entry.isFile()) continue;
          if (entry.isDirectory()) { await walk(rel+'/'); continue; }
          requireEvidence(entry.isFile());
          if (metadata.has(rel)) {
            requireEvidence((await fs.readFile(path.join(root,rel))).equals(metadata.get(rel)));
            missing.delete(rel);
          } else requireEvidence(expected.delete(rel));
        }
      }
      await walk(); requireEvidence(expected.size===0);
      for (const [rel,bytes] of missing) await atomic(ctx,path.join(root,rel),bytes,'migration');
      await syncDir(path.join(root,folder));
      await atomic(ctx,path.join(root,ownerName),ownerBytes,'owner');
      return {state:'migrated',code:'migrated'};
    },env,log);
  } catch (e) { return e.reason==='receipt_divergent'?halt(legacy):classify(e); }
}

export async function publishBatch(batch,{point=()=>{},env=process.env,log=line=>process.stderr.write(line+'\n')}={}) {
  const {kind,path:dir,realPath}=batch?.destination??{};
  if (kind!=='file' || typeof dir!=='string' || !path.isAbsolute(dir) || dir.includes('\0'))
    return halt('dest_mismatch');
  let projection;
  try {
    if (!['sealed','uploaded','acked'].includes(batch.state) ||
        batch.id!==`${batch.stream}/${batch.first}-${batch.last}`) return halt('invalid_batch');
    projection=projectBytes(batch);
  } catch { return halt('invalid_batch'); }
  try {
    const p=path.resolve(dir);
    if (!await stat(p)) {
      if (realPath) return halt('dest_mismatch');
      await fs.mkdir(p,{recursive:true,mode:0o700});
    }
    // A saved native path is a snapshot: never resolve it again through a
    // possibly redirected ancestor. Legacy path-only batches bind on entry.
    const pinned=realPath===undefined ? bindFileRoot(p).realPath : realPath;
    const root=bindFileRoot(p).realPath;
    if (typeof pinned!=='string' || rootKey(pinned)!==rootKey(root)) return halt('dest_mismatch');
    return await locked(root,point,async(assertHeld)=>{
      await point('locked',root);
      await assertHeld();
      if (env.MCP_JOURNAL_DRAIN_TEST==='1' || env.MCP_AUDIT_DURABLE==='1') await enroll({root,point,assertHeld});
      return project({root,point,assertHeld,tail:projection.sink==='tail'},projection,batch.state);
    },env,log);
  } catch (e) { return classify(e); }
}

// Existing JSONL only. Backpressure at each yield; memory O(chunk + largest row).
export async function* readDay(file, {onChunk = () => {}} = {}) {
  const p = path.resolve(file);
  if (!await regular(p)) throw Error('day_missing');
  const h = await fs.open(p,'r');
  try {
    const buf = Buffer.alloc(chunk);
    const decoder = new TextDecoder('utf-8',{fatal:true});
    let rest = '';
    for (;;) {
      const {bytesRead:n} = await h.read(buf,0,chunk,null);
      if (!n) break;
      onChunk(n);
      const lines = decoder.decode(buf.subarray(0,n),{stream:true}).split('\n');
      lines[0] = rest + lines[0];
      rest = lines.pop();
      for (const line of lines) yield JSON.parse(line);
    }
    rest += decoder.decode();
    if (rest) throw Error('incomplete_day');
  } finally { await h.close(); }
}
