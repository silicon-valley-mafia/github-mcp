import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {startAdmin} from '../test-browser/click-all-server.mjs';
import {SETTING_RULES, ADMIN_BOOKMARKS, retirementDue} from '../src/admin.js';
import {_resetSettings} from '../src/index.js';

test('ADMIN_UI: documented bookmarks, settings isolation, same session and reminder',async t=>{
  const docs=readFileSync(new URL('../../docs/ADMIN.md',import.meta.url),'utf8');
  const rows=[...docs.matchAll(/^\| `(\/admin[^`]*)` \| [^|]+ \| `([^`]+)` \| `([^`]+)` \|$/gm)];
  assert.deepEqual(rows.map(r=>r[1]),['/admin',...Object.keys(ADMIN_BOOKMARKS).map(v=>'/admin/'+v)]);
  assert.equal(Object.keys(SETTING_RULES).at(-1),'ADMIN_UI');
  const server=await startAdmin({listen:false});
  t.after(()=>server.close());
  const send=(path,init)=>server.handle(new Request(server.base+path,init));
  const post=body=>({method:'POST',headers:{'x-admin':'1','content-type':'application/json'},body:JSON.stringify(body)});
  const path='/admin/next-data/settings';
  assert.equal((await send(path,post({ADMIN_UI:'new'}))).status,401);
  const login=await send('/admin/login',post({passcode:server.passcode,password:server.password}));
  const cookie=login.headers.get('set-cookie').split(';')[0];
  const get=url=>send(url,{headers:{cookie}});
  const save=(value,extra={})=>{
    const req=post({ADMIN_UI:value});
    Object.assign(req.headers,{cookie},extra);
    return send(path,req);
  };
  const doc=()=>JSON.parse(server.m.get('settings'));
  const old=server.m.get('settings');
  assert.equal((await save('other')).status,400);
  assert.equal((await save('new',{origin:'https://other.invalid'})).status,403);
  assert.equal(server.m.get('settings'),old);
  async function check(modern){
    for(const [,bookmark,target,classic] of rows){
      for(const suffix of ['','/']){
        const r=await get(bookmark+suffix+'?from=bookmark');
        assert.equal(r.status,modern?302:200,bookmark);
        if(modern){
          assert.equal(r.headers.get('location'),target+'?from=bookmark');
          assert.equal(r.headers.get('cache-control'),'no-store');
        }else assert.match(await r.text(),/Try the new admin page/);
      }
      const explicit=await get(classic);
      assert.equal(explicit.status,200);
      assert.match(await explicit.text(),/href="\/admin\/classic\/usage"/);
      assert.match(await (await get(target)).text(),modern?/data-ui="new"/:/data-ui="classic"/);
    }
    assert.equal((await get('/admin/api/home')).status,200);
    assert.equal((await get('/admin/next')).status,200);
  }
  await check(false);
  const writes=[];
  const kv=server.env.STATE,put=kv.put.bind(kv);
  kv.put=async(k,...args)=>{writes.push(k);return put(k,...args)};
  const sessions=server.m.get('admin');
  assert.equal((await save('new')).status,200);
  assert.deepEqual(writes,['settings']);
  assert.equal(server.m.get('admin'),sessions);
  const start=doc().adminUiSince;
  assert.equal(start,doc().updated_at);
  await check(true);
  const cb='?code=fixture&state=fixture';
  assert.equal((await get('/admin/apps'+cb)).headers.get('location'),'/admin/classic/apps'+cb);
  await save('new');
  const req=post({action:'length',minutes:30});
  req.headers.cookie=cookie;
  assert.equal((await send('/admin/api/session',req)).status,200);
  assert.equal(doc().adminUiSince,start);
  const due=Date.parse(start)+14*86400000;
  const env={ADMIN_UI:'new',adminUiSince:start};
  assert.equal(retirementDue(env,due-1),false);
  assert.equal(retirementDue(env,due),true);
  assert.equal(retirementDue({...env,ADMIN_UI:'classic'},due),false);
  server.m.set('settings',JSON.stringify({...doc(),adminUiSince:new Date(Date.now()-15*86400000).toISOString()}));
  _resetSettings();
  assert.match(await (await get('/admin/next/home')).text(),/data-retire="yes"/);
  assert.doesNotMatch(await (await send('/admin/next/home')).text(),/data-retire|data-ui=/);
  assert.equal((await save('classic')).status,200);
  assert.equal(doc().adminUiSince,undefined);
  assert.equal(doc().values.admin_session_minutes,'30');
  await check(false);
  server.m.delete('admin');
  assert.equal((await get('/admin/classic')).status,404);
});
