// File projection only. The caller serializes writers per private root (including
// recovery before another batch); no live legacy writer or directory mutations.
// Retain a range intent with original sizes and prefix hashes. Rebuild a day
// from its verified prefix plus frozen bytes in a fresh sibling, fsync, rename,
// sync directory. A killed append leaves only disposable scratch. Replay accepts
// an exact completed span or repairs a matching torn suffix, never guesses from
// line contents. Tail, intent and final receipt use link for atomic no-replace
// publication. Receipt last; retain offsets to verify replays after later appends.
// Windows has no portable directory fsync in Node; sharing violations retry.
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {projectBytes, receiptPath, parseReceipt, verifyReceipt, frontier} from './journal-receipt.mjs';

const chunk = 64 * 1024;
const halt = code => ({state:'halted', code});
function requireMatch(ok) {
  if (!ok) throw Error('receipt_divergent');
}
const stat = p => fs.lstat(p).catch(e => {
  if (e.code !== 'ENOENT') throw e;
});

async function syncDir(dir) {
  if (process.platform === 'win32') return;
  const h = await fs.open(dir, 'r');
  try { await h.sync(); } finally { await h.close(); }
}

// Walk components before opening or creating anything under the bound root.
async function directory(dir, create = false) {
  const parent = path.dirname(dir);
  if (parent === dir) return true;
  if (!await directory(parent, create)) return false;
  const s = await stat(dir);
  if (s) {
    if (!s.isDirectory()) throw Error('unsafe_path');
  } else {
    if (!create) return false;
    await fs.mkdir(dir, {mode:0o700});
    await syncDir(parent);
  }
  return true;
}

async function regular(p) {
  if (!await directory(path.dirname(p))) return;
  const s = await stat(p);
  if (s && !s.isFile()) throw Error('unsafe_path');
  return s;
}

async function ranges(root, folder, receipt) {
  const dir = path.join(root, folder, receipt.stream);
  const names = await directory(dir) ? await fs.readdir(dir) : [];
  return frontier(names.map(n => `.mcp-receipts/v1/${receipt.stream}/${n}`), receipt);
}

async function atomic(p, replace, write, point) {
  const dir = path.dirname(p);
  await directory(dir, true);
  // Scratch is outside receipt/intent listings, on the same filesystem.
  const scratch = replace ? dir : path.dirname(dir);
  const tmp = path.join(scratch, `.mcp-${randomUUID()}.tmp`);
  const h = await fs.open(tmp, 'wx', 0o600);
  try {
    try {
      await write(h);
      await h.sync();
    } finally { await h.close(); }
    point('temp', p);
    if (replace) await fs.rename(tmp, p);
    else await fs.link(tmp, p);
    point(replace ? 'rename' : 'link', p);
    await syncDir(dir);
  } finally {
    await fs.unlink(tmp).catch(e => { if (e.code !== 'ENOENT') throw e; });
  }
}

// Hash and optionally copy exactly the old prefix without buffering a day.
async function prefix(p, size, out) {
  const hash = createHash('sha256');
  if (size) {
    const h = await fs.open(p, 'r');
    try {
      const buf = Buffer.alloc(chunk);
      let pos = 0, last;
      while (pos < size) {
        const {bytesRead:n} = await h.read(buf, 0, Math.min(chunk, size-pos), pos);
        requireMatch(n);
        const part = buf.subarray(0,n);
        hash.update(part);
        if (out) await out.writeFile(part);
        pos += n;
        last = part.at(-1);
      }
      requireMatch(last === 10);
    } finally { await h.close(); }
  }
  return hash.digest('hex');
}

async function inspect(p, bytes, base, published, tail) {
  const s = await regular(p);
  const {size, hash} = base;
  requireMatch(Number.isSafeInteger(size) && size >= 0 && (!tail || !size));
  const length = (s?.size ?? 0) - size;
  requireMatch(length >= 0 && (length <= bytes.length || (published && !tail)));
  requireMatch(await prefix(p, size) === hash);
  const n = Math.min(length, bytes.length);
  if (n) {
    const h = await fs.open(p, 'r');
    try {
      const buf = Buffer.alloc(n);
      let pos = 0;
      while (pos < n) {
        const {bytesRead:k} = await h.read(buf,pos,n-pos,size+pos);
        requireMatch(k);
        pos += k;
      }
      requireMatch(buf.equals(bytes.subarray(0,n)));
    } finally { await h.close(); }
  }
  const complete = n === bytes.length;
  requireMatch(complete || (!published && !(tail && s)));
  return complete;
}

export async function publishBatch(batch, {point = () => {}} = {}) {
  const {kind, path:root} = batch?.destination ?? {};
  if (kind !== 'file' || typeof root !== 'string' || !path.isAbsolute(root) ||
      root.includes('\0') || path.resolve(root) !== root) return halt('dest_mismatch');
  let projection;
  try {
    if (batch.state !== 'sealed' || batch.id !== `${batch.stream}/${batch.first}-${batch.last}`)
      return halt('invalid_batch');
    projection = projectBytes(batch);
  } catch { return halt('invalid_batch'); }
  const {receipt, files, sink} = projection;
  const tail = sink === 'tail';
  const marker = path.join(root, receiptPath(receipt));
  const intent = path.join(root, '.mcp-intents/v1', receipt.stream, path.basename(marker));
  const json = x => JSON.stringify(x) + '\n';
  try {
    const status = await ranges(root, '.mcp-receipts/v1', receipt);
    const stage = await ranges(root, '.mcp-intents/v1', receipt);
    const published = status === 'present';
    requireMatch(status !== 'divergent' && stage !== 'divergent');
    if (published) {
      requireMatch(stage === 'present' && await regular(marker));
      requireMatch(verifyReceipt(parseReceipt(await fs.readFile(marker)), receipt));
    }
    const targets = receipt.paths.map(rel => ({p:path.join(root,rel), bytes:files.get(rel)}));
    let bases = [];
    if (stage === 'present') {
      requireMatch(await regular(intent));
      const saved = JSON.parse(await fs.readFile(intent,'utf8'));
      requireMatch(verifyReceipt(saved?.receipt,receipt) && Array.isArray(saved.bases) &&
        saved.bases.length === targets.length && saved.bases.every(b => b && typeof b.hash === 'string'));
      bases = saved.bases;
    } else {
      for (const {p} of targets) {
        const existing = await regular(p);
        requireMatch(!tail || !existing);
        const size = existing?.size ?? 0;
        bases.push({size,hash:await prefix(p,size)});
      }
    }
    // Validate every target before changing even the first one.
    for (const [i,t] of targets.entries()) {
      t.complete = await inspect(t.p,t.bytes,bases[i],published,tail);
    }
    if (published) return {state:'already_published',code:null};
    if (stage === 'new') {
      await atomic(intent,false,h => h.writeFile(json({receipt,bases})),point);
    }
    for (const [i,{p,bytes,complete}] of targets.entries()) {
      if (complete) { await syncDir(path.dirname(p)); continue; }
      await atomic(p,!tail,async h => {
        if (!tail) {
          requireMatch(await prefix(p,bases[i].size,h) === bases[i].hash);
          const cut = Math.floor(bytes.length/2);
          await h.writeFile(bytes.subarray(0,cut));
          point('mid-append',p);
          await h.writeFile(bytes.subarray(cut));
        } else await h.writeFile(bytes);
      },point);
    }
    point('before-receipt',marker);
    await atomic(marker,false,h => h.writeFile(json(receipt)),point);
    return {state:'published',code:null};
  } catch (e) {
    if (e.message === 'unsafe_path') return halt('unsafe_path');
    if (e.message === 'receipt_divergent' || e instanceof SyntaxError) return halt('receipt_divergent');
    return {state:'retry',code:'file_io'};
  }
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
