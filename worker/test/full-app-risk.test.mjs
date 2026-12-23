import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {FULL_APP_PERMISSIONS,FULL_APP_ROWS,FULL_APP_JWT_ROWS} from '../src/full-app-catalog.js';
const rules=JSON.parse(readFileSync(new URL('../../scripts/full-app-risk.json',import.meta.url)));
test('every command has explicit risk, consistent effect and known permission defaults',()=>{
  for(const p of Object.keys(FULL_APP_PERMISSIONS)){
    assert.ok(Object.hasOwn(rules.permission_defaults,p),p);
    for(const field of ['get','write','delete'])assert.ok([1,2,3,4,5].includes(rules.permission_defaults[p][field]),p);
  }
  const overrides=rules.slug_overrides.map(r=>({...r,re:new RegExp(r.pattern)}));
  for(const [name,method,path,risk,effect,,perms] of [...FULL_APP_ROWS,...FULL_APP_JWT_ROWS]){
    assert.ok([1,2,3,4,5].includes(risk),name);
    const slug=name.split('/').at(-1);
    const read=['GET','HEAD'].includes(method)||rules.pure_post.includes(slug);
    if(!read)assert.ok(risk>=3,name);
    assert.equal(effect,read?'r':method==='DELETE'||risk===5||slug.startsWith('delete-')?'d':'w',name);
    const app=rules.app_level.find(r=>r[0]===name && r[1]===method && r[2]===path);
    const permissions=app?[]:perms.split('|').map(p=>p.split(':'));
    for(const [p] of permissions)assert.ok(Object.hasOwn(rules.permission_defaults,p),name);
    const normal=permissions.filter(([p])=>p!=='workflows');
    const defaults=(normal.length?normal:permissions).map(([p,access])=>
      rules.permission_defaults[p][access==='read'||['GET','HEAD'].includes(method)?'get':method==='DELETE'?'delete':'write']);
    const expected=overrides.find(o=>o.re.test(slug))?.risk ?? app?.[3] ?? Math.max(...defaults);
    assert.equal(risk,read?expected:Math.max(3,expected),name);
  }
});
test('unknown permission fails before generation, even without any endpoints',t=>{
  const dir=mkdtempSync(join(tmpdir(),'risk-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const src=join(dir,'input.json');
  writeFileSync(src,'{"unknown_permission":{"permissions":[]}}');
  const result=spawnSync(process.execPath,[fileURLToPath(new URL('../../scripts/gen-full-app-catalog.mjs',import.meta.url)),src],{encoding:'utf8'});
  assert.notEqual(result.status,0);
  assert.match(result.stderr,/Unknown permission: unknown_permission/);
});
