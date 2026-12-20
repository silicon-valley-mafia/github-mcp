import { inflateRawSync } from 'node:zlib';
import { gitBlobSha, sha256 } from './aggregator.mjs';

// Our archive parts are standard, single-disk ZIPs. Reject ZIP64, encryption,
// ambiguous names and inconsistent headers. Never extract paths or log text.
function index(bytes) {
  const end=bytes.lastIndexOf(Buffer.from('504b0506','hex'));
  if(end<0 || end+22+bytes.readUInt16LE(end+20)!==bytes.length || bytes.readUInt32LE(end+4)!==0) throw Error('Bad ZIP end');
  const count=bytes.readUInt16LE(end+10), start=bytes.readUInt32LE(end+16);
  if(!count || count===65535 || bytes.readUInt16LE(end+8)!==count || start+bytes.readUInt32LE(end+12)!==end) throw Error('Bad ZIP directory');
  const entries=new Map(), decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
  let at=start;
  for(let i=0;i<count;i++) {
    if(at+46>end || bytes.readUInt32LE(at)!==0x02014b50 || bytes.readUInt16LE(at+34)!==0) throw Error('Bad ZIP record');
    const flags=bytes.readUInt16LE(at+8), method=bytes.readUInt16LE(at+10);
    const size=bytes.readUInt32LE(at+24), packed=bytes.readUInt32LE(at+20);
    const len=bytes.readUInt16LE(at+28), local=bytes.readUInt32LE(at+42);
    if(!len || at+46+len>end || flags&1 || ![0,8].includes(method) || local+30>start ||
       bytes.readUInt32LE(local)!==0x04034b50 || bytes.readUInt16LE(local+6)!==flags ||
       bytes.readUInt16LE(local+8)!==method || bytes.readUInt16LE(local+26)!==len) throw Error('Bad local header');
    const raw=bytes.subarray(at+46,at+46+len), name=decoder.decode(raw);
    const offset=local+30+len+bytes.readUInt16LE(local+28);
    if(offset+packed>start || !raw.equals(bytes.subarray(local+30,local+30+len)) || entries.has(name) || name.includes('\0')) throw Error('Ambiguous ZIP entry');
    entries.set(name,{offset,packed,size,method});
    at+=46+len+bytes.readUInt16LE(at+30)+bytes.readUInt16LE(at+32);
  }
  if(at!==end) throw Error('Incomplete ZIP directory');
  return entries;
}

// GitHub lists numbered top-level logs and job/step logs. Match whole names,
// not substrings; an empty folder by itself is not a log entry.
export function jobNames(bytes) {
  const names=new Set();
  for(const path of index(bytes).keys()) {
    const match=/^\d+_([^/]+)\.txt$/.exec(path) || /^([^/]+)\/[^/]+\.txt$/.exec(path);
    if(match) names.add(match[1]);
    else if(/^[^/]+\.txt$/.test(path)) names.add(path.slice(0,-4));
  }
  return names;
}

// Legacy manifests have no file list. Read by immutable blob ID, verify the
// outer part and hash the one bounded inner ZIP before inspecting its index.
export async function sourceNames(gh,source,signal) {
  if(source.names) return source.names;
  const {url,part,row}=source;
  const bytes=await gh('GET',url,undefined,{signal,raw:true,accept:'application/vnd.github.raw+json',maxRawBytes:95000000});
  if(signal.aborted || !Buffer.isBuffer(bytes) || gitBlobSha(bytes)!==part) throw Error('Invalid archive part');
  const entry=index(bytes).get(row.logs);
  if(!entry || entry.size!==row.bytes || entry.size>=95000000) throw Error('Missing archived attempt');
  const data=bytes.subarray(entry.offset,entry.offset+entry.packed);
  const inner=entry.method===8 ? inflateRawSync(data,{maxOutputLength:entry.size}) : data;
  if(inner.length!==entry.size || sha256(inner)!==row.sha256) throw Error('Archive digest mismatch');
  return source.names=jobNames(inner);
}
