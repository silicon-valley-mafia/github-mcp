import test from 'node:test';
import assert from 'node:assert/strict';
import { checkCall, normalizeProfile, parseApiCall } from '../src/profiles.js';

const args={owner:'Acme',repo:'Project',issue_number:1};
const check=(limits,tool,input=args)=>checkCall(normalizeProfile({tier:'read-write',...limits}),tool,input);
for(const name of ['assign_copilot_to_issue','assign_copilot_to_issue_with_intent','create_pull_request_with_copilot']) {
  test(`Worker: ${name} requires unrestricted paths and branches`,()=>{
    assert.equal(check({deny_paths:['private/**']},name).code,'path_denied');
    const limits={write_branches:['dev/*']};
    assert.equal(check(limits,name).code,'branch_not_allowed');
    assert.equal(check(limits,name,{...args,branch:'dev/one',ref:'dev/one'}).code,'branch_not_allowed');
    assert.equal(check({},name).ok,true);
  });
}
test('github_api canonicalizes only the first segment before scope and effect checks',()=>{
  const limited={repos:['Acme/Project']};
  for(const [prefix,scope] of [['RePoS','repo'],['ORGS','org'],['Users','user']]){
    const path=`/${prefix}/Other/Project`;
    assert.equal(parseApiCall({method:'GET',path}).scope,scope);
    assert.equal(check(limited,'github_api',{method:'GET',path}).code,'repo_not_allowed');
  }
  const path='/Repos/Acme/Project/contents/CaseSensitive.md';
  assert.equal(parseApiCall({method:'GET',path}).path,'/repos/Acme/Project/contents/CaseSensitive.md');
  assert.equal(check(limited,'github_api',{method:'GET',path}).ok,true);
  assert.equal(parseApiCall({method:'PUT',path:'/REPOS/Acme/Project/pulls/1/merge'}).effect,'destructive');
});
