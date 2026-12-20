import test from 'node:test';
import assert from 'node:assert/strict';
import {contextFromHeaders,runWithContext} from '../call-context.mjs';
import {denyPathsHeader} from '../deny-paths.mjs';
import {makeOfficialWriteGuard,OFFICIAL_UNCHECKABLE} from '../aggregator.mjs';

for(const name of ['assign_copilot_to_issue','assign_copilot_to_issue_with_intent','create_pull_request_with_copilot']) {
  test(`Runner: ${name} cannot delegate files or branches under restrictions`,async()=>{
    const stats={checked:0,refused:0};
    const guard=makeOfficialWriteGuard(assert.fail,stats);
    const check=headers=>runWithContext(contextFromHeaders(headers),()=>guard(name,{owner:'Acme',repo:'Project',branch:'dev/one'}));
    assert.ok(OFFICIAL_UNCHECKABLE.has(name));
    assert.match(await check({'x-mcp-deny-paths':denyPathsHeader(['private/**'])}),/protected paths/);
    assert.match(await check({'x-mcp-branch-limited':'1'}),/listed branches/);
    assert.equal(await check({}),null);
    assert.equal(stats.refused,2);
  });
}
test('runner leaves ordinary review requests outside the agent writer restriction',async()=>{
  const guard=makeOfficialWriteGuard(assert.fail);
  await runWithContext(contextFromHeaders({'x-mcp-branch-limited':'1'}),async()=>{
    assert.equal(await guard('request_copilot_review',{}),null);
  });
});
