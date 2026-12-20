import test from 'node:test';
import assert from 'node:assert/strict';
import {allCommands, loadSnapshot} from '../../scripts/gen-commands-doc.mjs';
import {checkCall, normalizeProfile, reposOf} from '../../worker/src/profiles.js';

const limited = normalizeProfile({tier:'full',repos:['acme/widget'],workflow_writes:'on'});
const owner = normalizeProfile({tier:'full',repos:['acme/*']});
const repo = {owner:'acme',repo:'widget'};

test('S3c-01: every official, server and Worker tool defaults closed without a repository', () => {
  // Independent pinned inventory: do not import the implementation allow-list.
  const exceptions = new Set(['get_me','server_info','wake_runner','upload_chunk','delete_upload',
    'git_run','git_session_write','git_session_close']);
  const snapshot = loadSnapshot();
  const commands = allCommands(snapshot);
  for (const source of ['official','server','worker']) assert.ok(commands.some(c => c.source === source), source);
  const names = new Set(commands.map(c => c.name));
  for (const item of snapshot.tools) assert.ok(names.has(item.name), item.name);
  for (const {name,source} of commands) {
    for (const args of [{}, {query:'unscoped', session_id:'fixture'}]) {
      const result = checkCall(limited, name, args);
      if (!exceptions.has(name)) assert.equal(result.ok, false, `${source}: ${name}`);
    }
  }
  for (const name of exceptions) assert.equal(checkCall(limited,name,{}).ok,true,name);
  assert.equal(checkCall(limited,'future_tool',{}).code,'repo_not_allowed');
});

test('S3c-01: owner-only operations require that owner wildcard; searches must actually be scoped', () => {
  for (const key of ['org','organization','user','owner']) {
    const args = {[key]:'acme'};
    assert.deepEqual(reposOf('owner_operation',args),['acme/*']);
    assert.equal(checkCall(limited,'owner_operation',args).code,'repo_not_allowed');
    assert.equal(checkCall(owner,'owner_operation',args).ok,true);
    assert.equal(checkCall(owner,'owner_operation',{[key]:'other'}).ok,false);
  }
  assert.equal(checkCall(owner,'get_team_members',{org:'acme',team_slug:'dev'}).ok,true);
  assert.equal(checkCall(limited,'get_team_members',{org:'acme',...repo}).ok,false);
  for (const tool of ['get_teams','search_users']) assert.equal(checkCall(limited,tool,{...repo,query:'test'}).ok,false);
  for (const tool of ['search','search_code','search_issues','search_commits','search_pull_requests','search_repositories']) {
    assert.equal(checkCall(limited,tool,{query:'repo:acme/widget test'}).ok,true,tool);
    for (const query of ['test','-repo:acme/widget','org:acme','repo:other/r'])
      assert.equal(checkCall(limited,tool,{query,...repo}).code,'repo_not_allowed',tool);
  }
  assert.equal(checkCall(owner,'search_repositories',{query:'org:acme'}).ok,true);
  assert.equal(checkCall(owner,'github_api',{path:'/user/repos',org:'acme'}).ok,false);
  const list = {method:'GET',path:'/user/repos',completionList:true};
  assert.equal(checkCall(limited,'github_api',list).code,'repo_not_allowed');
  assert.equal(checkCall({...limited,deny_tools:['github_api']},'github_api',list,Date.now(),{completionList:true}).code,'tool_denied');
  assert.equal(checkCall(limited,'github_api',{path:'/search/repositories',query:{q:'repo:acme/widget'}}).ok,true);
  assert.equal(checkCall(normalizeProfile({tier:'full'}),'get_teams',{}).ok,true);
});

test('S3c-02: even a broad write glob cannot authorize a prefixed branch or revision expression', () => {
  for (const rule of ['*','agent/*']) {
    const p = normalizeProfile({tier:'full',write_branches:[rule],workflow_writes:'on'});
    for (const branch of ['heads/agent/x','refs/heads/agent/x','refs/tags/x','tags/x','tags/agent/x','agent/a..b','agent/x@{1}']) {
      for (const [tool,fields] of [['git_push',{branch}],['commit_files',{branch}],['update_ref',{ref:branch}],
        ['git_branch_transfer',{source_branch:branch}],['git_branch_transfer',{branch,source_branch:'agent/a'}],
        ['git_branch_transfer',{branch:'agent/a',source_branch:branch,delete_source:true}],
        ['download_folder',{save_to:{...repo,branch}}]]) {
        assert.equal(checkCall(p,tool,{...repo,...fields}).code,'branch_not_allowed',`${tool} ${branch}`);
      }
    }
    assert.equal(checkCall(p,'git_push',{...repo,branch:'agent/x'}).ok,true);
  }
});
