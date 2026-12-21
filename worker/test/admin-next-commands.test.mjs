import test from 'node:test';
import assert from 'node:assert/strict';
import { countBody, findBody } from '../admin-ui/src/pages/commands.js';
import { assets } from '../src/admin-next/assets.gen.js';
import { runBody, graphBody, displayRisk, safeResult } from '../admin-ui/src/pages/command-console.js';
import { runInNewContext } from 'node:vm';
import { drafts } from '../admin-ui/src/core/store.js';
import { commandsFixture } from '../test-browser/click-all-server.mjs';
import { readFileSync } from 'node:fs';

test('classic App commands Save renders the stubbed configuration before refreshing', async () => {
  const lines = readFileSync(new URL('../src/admin.js',import.meta.url),'utf8').split('\n');
  const handlers = ['const rmsg=', 'async function faSet('].map(prefix =>
    lines.find(line => line.startsWith(prefix))).join('\n');
  for (const [on, app] of [[false,'fixture'],[true,'second']]) {
    const nodes = {faon:{checked:on},faapp:{value:app},famsg:{innerHTML:''}};
    let refreshed = false;
    const save = runInNewContext(handlers + '\nfaSet', {
      $:id=>nodes[id], esc:String, faWasOn:false, confirm:()=>true,
      api:async (path,body)=>{
        assert.equal(path,'/admin/api/fullapp');
        assert.deepEqual(JSON.parse(JSON.stringify(body)),{action:'set',on,app});
        return {s:200,d:commandsFixture(body)};
      },
      faLoad:()=>{ refreshed = true; }, xLoad:()=>{}
    });
    await save();
    assert.ok(nodes.famsg.innerHTML.includes(`App commands ${on ? 'ON' : 'OFF'} · App ${app}`));
    assert.ok(refreshed);
  }
  assert.equal(commandsFixture({action:'set',on:false}).cfg.app,commandsFixture().cfg.app);
});

test('read-only catalog requests preserve classic strings and exclude execution fields', () => {
  for (const policy of ['off','1','2','3 +perm:issues -delete-*','4','5 tokens']) {
    assert.deepEqual(countBody(policy),{action:'count',full_app:policy});
  }
  const fields = {find:' /repos ',permission:'issues',kind:'R',max_risk:'3'};
  assert.equal(JSON.stringify(findBody({...fields,action:'run',params:{}})),
    JSON.stringify({action:'find',...fields,limit:150}));
});

test('classic REST ordering, typed fields, JSON overrides and preview default', () => {
  const schema = {command:'example',risk:4};
  const fields = [
    {area:'path',name:'owner',value:' example '},
    {area:'query',name:'page',value:'2',type:'integer'},
    {area:'body',name:'active',value:'false',type:'boolean'},
    {area:'body',name:'labels',value:'["one"]',type:'array'}
  ];
  const body = runBody(schema,fields,{account:' org ',query:'{"page":3}',body:'{"note":"ok"}'});
  assert.equal(JSON.stringify(body),JSON.stringify({action:'run',command:'example',params:{owner:'example'},
    query:{page:3},body:{active:false,labels:['one'],note:'ok'},account:'org',dry_run:true}));
  assert.equal(displayRisk(body,schema),4);
  assert.equal(displayRisk(body,{}),5);
  assert.deepEqual(runBody(schema,fields,{account:'',body:'[1]'}).body,[1]);
  assert.throws(()=>runBody(schema,fields,{account:'',query:'{'}));
});

test('GraphQL preview defaults and high-risk operations', () => {
  const body = graphBody(' query { viewer { login } } ','{}',' ');
  assert.equal(JSON.stringify(body),'{"action":"graphql","graphql":"query { viewer { login } }","variables":{},"dry_run":true}');
  assert.equal(displayRisk(body),2);
  for (const q of ['# a comment\nmutation Example { fixture }','query X { a } mutation Y { b }','subscription X { a }'])
    assert.equal(displayRisk(graphBody(q,'','')),5);
  assert.throws(()=>graphBody('','',''));
  assert.throws(()=>graphBody('query { a }','{',''));
});

test('filtered results do not echo raw text, headers, aliases, credentials or arbitrary strings', () => {
  const sample = {status:200,access_token:'CANARY',headers:{authorization:'CANARY'},data:[
    {alias:'CANARY',login:'CANARY',url:'https://example.invalid/?sig=CANARY',CANARY_KEY:'CANARY'}]};
  for (const response of [sample,{text:JSON.stringify(sample)},{text:'CANARY'},{error:'CANARY'}])
    assert.ok(!JSON.stringify(safeResult(response)).includes('CANARY'));
  assert.equal(safeResult(sample).status,200);
});

test('Agents and Keys read the very same draft map from the shell', () => {
  const owner = {};
  const marker = {};
  const reads = [];
  for (const name of ['agents.js','keys.js']) {
    const shared = {get drafts() { reads.push(drafts); return drafts; }};
    const script = {shared};
    runInNewContext(assets.find(a=>a.name===name).body,{document:{currentScript:script}});
    assert.equal(typeof script.mount,'function');
    if (name==='agents.js') reads[0].set(owner,marker);
    else assert.equal(reads.at(-1).get(owner),marker);
  }
  assert.deepEqual(reads,[drafts,drafts]);
  drafts.delete(owner);
});

test('admin build includes shell and separately hashed section scripts', () => {
  for (const name of ['app.js','agents.js','keys.js','commands.js']) {
    const asset = assets.find(item => item.name === name);
    assert.equal(asset?.type,'text/javascript',name);
    assert.match(asset.hash,/^[a-f0-9]{20}$/);
  }
});
