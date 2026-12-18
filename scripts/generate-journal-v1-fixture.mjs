// From the repo root, with Node v22.24.0 (SQLite 3.54.1) and full git history:
// node scripts/generate-journal-v1-fixture.mjs basic
// node scripts/generate-journal-v1-fixture.mjs pruned
// Optional second argument: directory containing the two already-exported #461 modules.
// Both paths verify source bytes before loading. Output: raw DB SHA-256 + deflated DB.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {pathToFileURL} from 'node:url';
import {deflateRawSync} from 'node:zlib';

const rev='db59dfee6b7eb59a91bbdeb1fdd446f26e98a27c'; // #461 squash on main
const digests={'journal-store.mjs':'18bf2417e5e4784dc60aea5dc08212d299b4a1e70ecb9bf9d6bff7278b9bdfdd',
  'journal-writer.mjs':'813b6789860798891a41c611a3b9f670aaf1c5136f0f6490bfcee9b47f39f174'};
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
const [variant='basic',source]=process.argv.slice(2);
if(!['basic','pruned'].includes(variant))throw Error('expected basic or pruned');
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'make-v1-')),dir=path.join(tmp,'journal');
const originalUUID=crypto.randomUUID,originalNow=Date.now;
try {
  for(const [name,digest] of Object.entries(digests)){
    const b=source?fs.readFileSync(path.join(source,name)):execFileSync('git',['show',`${rev}:runner/${name}`]);
    if(hash(b)!==digest)throw Error('wrong v1 source: '+name);
    fs.writeFileSync(path.join(tmp,name),b);
  }
  // Replay only the nondeterministic inputs to the original fixture. Never patch SQLite.
  let at=1797618674086,serial=0;Date.now=()=>at;
  crypto.randomUUID=()=>++serial===1?'4a67e68b-df90-431c-bb06-b1608802f1d7':
    '00000000-0000-4000-8000-'+String(serial).padStart(12,'0');
  syncBuiltinESMExports();
  const load=name=>import(pathToFileURL(path.join(tmp,name)).href);
  const {openJournal}=await load('journal-store.mjs'),{openJournalWriter}=await load('journal-writer.mjs');
  const w=openJournalWriter({dir,groupMs:0});
  try { for(const [sink,n,time] of [['audit',1,1797618674086],['tail',2,1797618674088],['audit',3,1797618674090]]){
    at=time;await w.append(sink,'old',n);
  }} finally { w.close(); }
  const j=openJournal({dir});
  try {
    at=1797618674100;const b=j.seal('audit',2);j.markUploaded(b.id,{commit:'v1-receipt'});
    at=1797618674109;j.append('audit','old',4);
    if(variant==='pruned'){
      j.ack(b.id);j.prune(at); // remove global seq 1 and 3, not seq 2
      j.seal('tail',1);j.seal('audit',1);
      for(const n of [5,6,7,8])j.append('audit','old',n);
      const b2=j.seal('audit',2);j.markUploaded(b2.id,{commit:'second'});j.ack(b2.id);
      const b3=j.seal('audit',1);j.markUploaded(b3.id,{commit:'third'});
    }
  } finally { j.close(); }
  const db=fs.readFileSync(path.join(dir,'spool.sqlite3'));
  console.log(JSON.stringify({sha256:hash(db),base64:deflateRawSync(db,{level:9}).toString('base64')}));
} finally {
  crypto.randomUUID=originalUUID;Date.now=originalNow;syncBuiltinESMExports();
  fs.rmSync(tmp,{recursive:true,force:true,maxRetries:5});
}
