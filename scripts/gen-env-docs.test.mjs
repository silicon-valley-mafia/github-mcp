import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {inventory,sourceNames} from './gen-env-docs.mjs';
import {logFields} from '../worker/src/admin-next/log-writes.js';

test('direct, bracket, helper, registry, destructured and shell inputs',()=>{
  const found=sourceNames(`
    const {FIRST: alias, SECOND} = process.env;
    env?.OPTIONAL; env['BRACKET']; process.env.DIRECT;
    limit(env,'BATCH_SIZE',4); envGet(process.env, "MY_PATH");
    const TOKEN_VARS = ['ONE_TOKEN', 'OTHER_TOKEN'];
    const get = k => env[k]; get('READ_THROUGH_HELPER');
    env[prefix+'APP_ID'];
    // env.COMMENT
    /** env.NOT_REAL */
    /* process.env.FALSE_SETTING
       limit(env,'COMMENT_ONLY') */
    map.get('NOT_ENV');
  `);
  assert.deepEqual([...found].sort(),[
    'BATCH_SIZE','BRACKET','DIRECT','FIRST','MCP_AUDIT_UPLOAD_APP_ID','MCP_TAIL_UPLOAD_APP_ID',
    'MY_PATH','ONE_TOKEN','OPTIONAL','OTHER_TOKEN','READ_THROUGH_HELPER','SECOND'
  ]);
  assert.deepEqual([...sourceNames('A=local\nB=${B:-1}\necho "$A $FROM_PARENT"',true)].sort(),['B','FROM_PARENT']);
});

test('operator coverage includes indirect reads and all review settings',()=>{
  const {names,jobs}=inventory();
  for(const name of `ADMIN_DISABLE_WORKFLOW SNAPSHOT_WORKFLOW RUNNER_WORKFLOW RUNNER_REF FORWARD_TIMEOUT_MS
    WAKE_WAIT_MS WAKE_POLL_MS TIMED_SHADOW_SAMPLE TIMED_SHADOW_COHORT TIMED_SHADOW_RECONCILE_BATCH CODE_GUARD
    GIT_SEPARATE_USER EXTRA_TOKENS_PREFER REPO_TOKEN_RULES FULL_APP_TOOL FULL_APP_MAX_RISK FULL_APP_NAME
    IDEMPOTENCY_TTL_MS GMS_EXTRA_FEATURES GMS_WATCH_DIR LOG_KEEP_WORKFLOW RUNNER_LOG_FILES HK_WEEKLY_SUMMARY
    MCP_UPLOAD_BATCH_EVENTS MCP_UPLOAD_BATCH_KIB MCP_TAIL_UPLOAD_PRIVATE_KEY_FILE MCP_AUDIT_UPLOAD_AUTH
    STORAGE_DRILL_REPO_OLD`.split(/\s+/)) assert.ok(names.has(name),name);
  assert.ok(names.get('GIT_SEPARATE_USER').has('runner'));
  assert.ok(names.get('DAY_IN').has('scripts'));
  assert.ok(names.get('VPC_PORT').has('scripts'));
  for(const key of Object.keys(logFields)) assert.ok(names.get(key)?.has('runner'),key);
  const sections=readFileSync('docs/ENV.md','utf8').split(/^## /m);
  assert.deepEqual(sections.slice(1).map(s=>s.split('\n')[0]),['Settings','Platform names','Workflow-local names']);
  for(const [i,name] of [[1,'MCP_KEY'],[2,'GITHUB_ENV'],[3,'DAY_IN']])
    assert.ok(sections[i].includes(`| \`${name}\` |`));
  assert.ok(jobs.find(j=>j.file==='deploy.yml').secrets.includes('dynamic: steps.inbox_refs.outputs.pat1'));
});

test('check rejects undocumented additions and stale files without writing',t=>{
  const root=mkdtempSync(join(tmpdir(),'operator-docs-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const file=path=>join(root,path);
  const put=(path,text)=>writeFileSync(file(path),text);
  const read=path=>readFileSync(file(path),'utf8');
  for(const dir of ['worker/src','runner','scripts','.github/workflows','docs'])mkdirSync(file(dir),{recursive:true});
  put('worker/wrangler.toml','');
  const manifest=JSON.parse(readFileSync(new URL('../docs/env-descriptions.json',import.meta.url)));
  manifest.workflows['fixture.yaml']='Check a scheduled fixture.';
  put('docs/env-descriptions.json',JSON.stringify(manifest));
  put('.github/workflows/fixture.yaml',`name: Test fixture
on:
  schedule:
    - cron: '15 2 * * *'
  workflow_dispatch:
jobs:
  demo:
    timeout-minutes: 12
    env:
      MCP_KEY: \${{ secrets['MCP_KEY'] }}
    steps:
      - run: |
          echo 'timeout-minutes: 9'
          echo 'not-a-secret-value'
`);
  const script=fileURLToPath(new URL('./gen-env-docs.mjs',import.meta.url));
  const run=(...args)=>execFileSync(process.execPath,[script,...args],{cwd:root,stdio:'pipe'});
  const check=()=>run('--check');
  run(); check();
  const wf=read('docs/WORKFLOWS.md');
  assert.match(wf,/schedule, workflow_dispatch.*15 2 \* \* \*.*demo: 12.*MCP_KEY/);
  assert.doesNotMatch(wf,/not-a-secret-value|timeout-minutes: 9/);
  for(const path of ['docs/ENV.md','docs/WORKFLOWS.md']){
    const before=read(path);
    put(path,'stale');
    assert.throws(check,/Stale:/);
    assert.equal(read(path),'stale');
    put(path,before);
  }
  put('runner/new.mjs',`limit(env,'UNLISTED_NEW_LIMIT',123)`);
  put('worker/src/new.js','env.UNLISTED_NEW_WORKER');
  put('scripts/new.mjs','process.env.SCRIPT_ONLY');
  put('.github/workflows/new.yml','on: push\njobs:\n  demo:\n    env: { TEST: "${{ vars.FUTURE_SETTING }}" }');
  assert.throws(check,e=>['UNLISTED_NEW_LIMIT','UNLISTED_NEW_WORKER','FUTURE_SETTING','SCRIPT_ONLY','new.yml'].every(k=>e.message.includes(k)));
});
