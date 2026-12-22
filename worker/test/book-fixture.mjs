import assert from 'node:assert/strict';
import { PolicyPublisher } from '../src/policy-publisher.js';
import { writerScope } from '../src/policy-writer.js';
const sqlite = await import('node:sqlite').catch(()=>null);
export const modes = sqlite ? ['kv','book'] : ['kv'];
export const bookOptions = {skip:!sqlite && 'requires node:sqlite'};
export function publisher(t,kv,guard) {
  const db=new sqlite.DatabaseSync(':memory:');
  t.after(()=>db.close());
  const storage={sql:{exec(q,...args){
    const rows=db.prepare(q).all(...args.map(x=>x instanceof ArrayBuffer ? new Uint8Array(x) : x));
    return {toArray:()=>rows};
  }},transactionSync(fn){
    db.exec('BEGIN');
    try {const result=fn();db.exec('COMMIT');return result;}
    catch(e){db.exec('ROLLBACK');throw e;}
  }};
  const reopen=()=>new PolicyPublisher({storage},kv,guard);
  return {db,reopen,book:reopen()};
}
// Give each trace a fresh private Book with exactly the same preimage as KV.
export async function arrange(t,mode,env,doc) {
  if(mode==='kv') return env;
  const before=JSON.stringify(doc);
  env.STATE.m.set('profiles',before);
  const {book}=publisher(t,env.STATE);
  const seed=await book.seed(before);
  assert.equal((await book.setMode('book',seed.digest)).ok,true);
  assert.equal((await book.read()).text,before);
  const scope=writerScope(env,()=>book);
  scope.fixtureBook=book;
  return scope;
}
