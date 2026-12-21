import test from 'node:test';
import assert from 'node:assert/strict';
import {searchTools,unwrapPrefix} from '../src/listing.js';
import {canonicalCatalog} from '../src/index.js';
import {readRpc} from '../src/rpc-reader.js';
test('A18: the eleventh term matters even after repeats',()=>{
 const args=unwrapPrefix({arguments:{find:'list commits '.repeat(5)+'zzzneverfound'}}).params.arguments;
 assert.equal(searchTools([{name:'list_commits'}],args).total,0);
 assert.match(searchTools([],{query:'a'.repeat(2049)}).error,/2048/);
});
test('A07: canonical catalogs ignore tool and property order but not schema changes',()=>{
 const a=[{name:'b',description:'test'},{name:'a'}];assert.equal(canonicalCatalog(a),canonicalCatalog([{name:'a'},{description:'test',name:'b'}]));
 assert.notEqual(canonicalCatalog(a),canonicalCatalog([{name:'a'}]));
});
test('A16: Worker matcher refuses unrelated IDs and malformed error envelopes',async()=>{
 for(const body of [{id:9,result:{}},{id:1,error:'bad'},{id:1,result:{},error:{code:1,message:'bad'}}])await assert.rejects(readRpc(Response.json(body),1));
});
