import test from 'node:test';
import assert from 'node:assert/strict';
import {readdirSync,readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join,relative} from 'node:path';

// Our pinned compatibility date does not enable fetch_redirect_error.
const forbidden = /\bredirect\b["'`]?\s*:\s*(["'`])error\1/;
test('redirect guard recognizes quoted keys, multiline whitespace and all literal styles',()=>{
  for(const q of ["'",'"','`']) {
    assert.match(`redirect:${q}error${q}`,forbidden);
    assert.match(`"redirect" \n :\t${q}error${q}`,forbidden);
  }
  assert.doesNotMatch(`redirect: 'manual'`,forbidden);
});
test('worker/src: never use unsupported redirect error mode; use manual and refuse redirects',()=>{
  const root=fileURLToPath(new URL('../src/',import.meta.url));
  const violations=[];
  function scan(dir){
    for(const entry of readdirSync(dir,{withFileTypes:true})){
      const path=join(dir,entry.name);
      if(entry.isDirectory())scan(path);
      else if(entry.isFile()){
        const source=readFileSync(path,'utf8');
        const index=source.search(forbidden);
        if(index!==-1)violations.push(`${relative(root,path)}:${source.slice(0,index).split('\n').length}`);
      }
    }
  }
  scan(root);
  assert.deepEqual(violations,[]);
});
