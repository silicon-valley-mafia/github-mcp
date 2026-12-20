import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {generateKeyPairSync} from 'node:crypto';
import {references,sync} from '../../scripts/worker-inbox-secrets.mjs';
import {archiveAccess,archiveCodes,archiveResult,targets} from '../src/pc-inbox-archive.js';

const read=p=>readFileSync(new URL(p,import.meta.url),'utf8').replaceAll('\r\n','\n');
const workflow=read('../../.github/workflows/deploy.yml');
const deploy=workflow.split('- name: "Deploy Worker"')[1].split('- name: "Upload Worker secrets"')[0];
const upload=workflow.split('- name: "Upload Worker secrets"')[1].split('- name: "Health check"')[0];
const bindings=new Set(['PC_HUB','PC_INBOX','TIMED_SHADOW','POLICY_BOOK']);
const secrets=new Set(['PC_CONNECTIONS','GH_APP_ID','GH_APP_PRIVATE_KEY']);
const names=deploy.match(/for v in ([\s\S]*?); do/)[1].replaceAll('\\','').trim().split(/\s+/);
const target='[{"role":"pc_inbox","auth":"app"}]';

test('deploy covers Worker PC, policy, timed and storage reads; bindings and secrets stay separate',()=>{
  const reads=new Set(['PC_INBOX_REPO','LOG_KEEP_REPO','STORAGE_VIEW_MIN','STORAGE_ROLLOVER_MAX_CREATES','AUDIT']);
  const root=new URL('../src/',import.meta.url);
  for(const file of readdirSync(root,{recursive:true}).filter(f=>/\.[cm]?js$/.test(f))) {
    const src=readFileSync(new URL(file.replaceAll('\\','/'),root),'utf8');
    for(const m of src.matchAll(/\b(?:env|rawEnv|e)\s*(?:\??\.|\??\.?\[\s*['"])((?:PC|POLICY|TIMED|STORAGE)_[A-Z0-9_]+)/g))
      reads.add(m[1]);
  }
  assert.ok(reads.has('PC_PROVIDER') && reads.has('PC_CONNECTIONS') && reads.has('TIMED_SHADOW_RECONCILE_BATCH'));
  for(const key of reads) {
    if(bindings.has(key)) {
      assert.ok(read('../wrangler.toml').includes(`name = "${key}"`));
      assert.ok(!names.includes(key));
    } else if(!secrets.has(key))assert.ok(names.includes(key),`missing --var ${key}`);
  }
  for(const key of names)assert.ok(deploy.includes(`${key}: \${{ vars.${key} }}`),`missing vars.${key}`);
  for(const key of secrets) {
    assert.ok(upload.includes(`secrets.${key}`));
    assert.ok(!names.includes(key) && !deploy.includes(`vars.${key}`));
  }
  assert.match(upload,/worker-inbox-secrets\.mjs sync/);
  for(let i=1;i<=3;i++)assert.ok(upload.includes(`secrets[steps.inbox_refs.outputs.pat${i}]`));
  assert.doesNotMatch(workflow,/toJSON\(\s*secrets\s*\)/i);
});

test('rollover creation cap reaches both deploy and hosted runner',()=>{
  const key='STORAGE_ROLLOVER_MAX_CREATES';
  assert.ok(names.includes(key));
  for(const yaml of [deploy,read('../../.github/workflows/runner.yml')])
    assert.ok(yaml.includes(`${key}: \${{ vars.${key} }}`));
});

test('actual deployment argument loop preserves multiline JSON as a single value and omits blanks',
  {skip:process.platform==='win32' && 'deployment runs on Ubuntu'},()=>{
    const json='[\n  { "auth": "app", "branch": "ops/logs", "role": "pc_inbox" }\n]';
    const loop=deploy.slice(deploy.indexOf('extra=()'),deploy.indexOf('npx --yes wrangler'));
    const run=spawnSync('bash',['-ec',loop+`printf '%s\\0' "\${extra[@]}"`],{
      env:{PATH:process.env.PATH,PC_INBOX_ARCHIVE_TARGETS:json,PC_INBOX_ARCHIVE_DAYS:'0',PC_PROVIDER:'',PC_CONNECTIONS:'never-a-var'},
      encoding:'utf8'
    });
    assert.equal(run.status,0,run.stderr);
    assert.deepEqual(run.stdout.split('\0'),['--var','PC_INBOX_ARCHIVE_TARGETS:'+json,'--var','PC_INBOX_ARCHIVE_DAYS:0','']);
    assert.match(deploy,/deploy --var "GH_REPO:\$GH_REPO" "\$\{extra\[@\]\}"/);
  });

test('only validated PAT references can select a secret, including per-inbox overrides',()=>{
  assert.deepEqual(references({PC_INBOX_ARCHIVE_TARGETS:target}),[]);
  const pat={role:'pc_inbox',auth:'pat',secret:'PC_INBOX_PAT_LOGS'};
  assert.deepEqual(references({PC_INBOX_ARCHIVE_TARGETS:JSON.stringify([pat]),PC_INBOX_PAT_NAMES:'PC_INBOX_PAT_A,PC_INBOX_PAT_LOGS'}),
    ['PC_INBOX_PAT_A','PC_INBOX_PAT_LOGS']);
  for(const name of ['MCP_GH_PAT','PC_INBOX_PAT_A\nx=y','PC_INBOX_PAT_A PC_INBOX_PAT_B PC_INBOX_PAT_C PC_INBOX_PAT_D'])
    assert.throws(()=>references({PC_INBOX_PAT_NAMES:name}));
  assert.throws(()=>references({PC_INBOX_ARCHIVE_TARGETS:JSON.stringify([{...pat,secret:'RUNNER_KEY'}])}));
});

test('sync puts by stdin and deletes only removed managed secrets; deletion errors fail deployment',()=>{
  const calls=[];
  const existing=['PC_CONNECTIONS','GH_APP_ID','GH_APP_PRIVATE_KEY','PC_INBOX_PAT_OLD','MCP_KEY','ADMIN_MASTER_PASSWORD'];
  const run=(args,input)=>{calls.push({args,input});return JSON.stringify(existing.map(name=>({name})));};
  sync({PC_CONNECTIONS:'mapping',GH_APP_ID:'123',GH_APP_PRIVATE_KEY:'line1\nline2',
    PAT_NAME_1:'PC_INBOX_PAT_NEW',PAT_VALUE_1:'fixture'},run);
  assert.deepEqual(calls.slice(1).map(c=>c.args),[['put','PC_CONNECTIONS'],['put','GH_APP_ID'],
    ['put','GH_APP_PRIVATE_KEY'],['put','PC_INBOX_PAT_NEW'],['delete','PC_INBOX_PAT_OLD']]);
  assert.equal(calls[3].input,'line1\nline2');
  calls.length=0;sync({},run);
  assert.deepEqual(calls.slice(1).map(c=>c.args[1]),existing.slice(0,4));
  assert.throws(()=>sync({},args=>{if(args[0]==='delete')throw Error('refused');return run(args);}),/refused/);
  assert.throws(()=>sync({PAT_NAME_1:'RUNNER_KEY'},run));
});

test('archive result vocabulary retains request_budget and fails closed for unknown text',()=>{
  for(const code of Object.values(archiveCodes))assert.equal(archiveResult(code),code);
  assert.equal(archiveResult('request_budget'),'request_budget');
  assert.equal(archiveResult('request_limit'),'unknown');
  assert.equal(archiveResult('http_403'),'http_403');
  assert.equal(archiveResult('secret text'),'unknown');
});

test('App status uses scoped Contents grant, checks private branch, caches by successor and expires',async()=>{
  const env={PC_INBOX_ARCHIVE_TARGETS:target,GH_APP_ID:'123',
    GH_APP_PRIVATE_KEY:generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({format:'pem',type:'pkcs8'})};
  const calls=[];let now=0,grant='write';
  const fake=async(url,init)=>{
    calls.push(url);
    assert.equal(init.redirect,'error');
    if(url.endsWith('/installation'))return url.includes('/next/')?Response.json({},{status:404}):Response.json({id:42});
    if(url.endsWith('/access_tokens')) {
      assert.deepEqual(JSON.parse(init.body),{repositories:['current'],permissions:{contents:'write'}});
      return Response.json({token:'fixture',permissions:{contents:grant}});
    }
    assert.equal(init.headers.authorization,'Bearer fixture');
    return Response.json(url.endsWith('/branches/main')?{name:'main'}:{private:true,visibility:'private',full_name:'o/current'});
  };
  const check=repo=>archiveAccess(env,repo,undefined,fake,()=>now);
  assert.equal(await check('o/current'),'verified');
  assert.equal(await check('o/current'),'verified');assert.equal(calls.length,4);
  assert.equal(await check('o/next'),'http_404');assert.equal(calls.length,5);
  grant='read';now+=60001;
  assert.equal(await check('o/current'),'unconfirmed');
});

test('PAT access uses the named credential, never tests write on public or denied targets',async()=>{
  const env={PC_INBOX_PAT_A:'fixture',MCP_GH_PAT:'not-the-archive-token'};
  const list=targets({PC_INBOX_ARCHIVE_TARGETS:'[{"role":"pc_inbox","auth":"pat","secret":"PC_INBOX_PAT_A"}]'});
  let probes=0;
  const fake=async(url,init)=>{
    assert.equal(init.headers.authorization,'Bearer fixture');
    if(url.endsWith('/git/blobs')) {
      assert.equal(init.method,'POST');assert.equal(JSON.parse(init.body).content,'');probes++;
      return Response.json({sha:'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'});
    }
    if(url.endsWith('/branches/main'))return Response.json({name:'main'});
    const full_name=url.split('/repos/')[1];
    return Response.json({full_name,private:full_name!=='o/public',visibility:'private',permissions:{push:full_name!=='o/denied'}});
  };
  for(const [repo,expected] of [['o/public','not_private'],['o/denied','write_denied'],['o/allowed','verified']])
    assert.equal(await archiveAccess(env,repo,list,fake),expected);
  assert.equal(probes,1);
  assert.equal(await archiveAccess({},'o/allowed',list,fake),'credential');
});
