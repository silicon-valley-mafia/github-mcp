import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canReadAnalytics } from '../../scripts/cf-analytics-preflight.mjs';

const env = {CF_ANALYTICS_TOKEN:'synthetic', CF_ANALYTICS_ACCOUNT:'fixture'};
const result = rows => ({data:{viewer:{accounts:[{workersInvocationsAdaptive:rows}]}}});

test('analytics preflight: one UTC query, including empty days and zero requests', async () => {
  for (const rows of [[], [{sum:{requests:0}}], [{sum:{requests:17}}]]) {
    let sent;
    const ok = await canReadAnalytics(env, async (url,init) => {
      sent = {url,init};return Response.json(result(rows));
    },new Date('2026-12-20T23:59:59-05:00'));
    assert.equal(ok,true);
    assert.equal(sent.url,'https://api.cloudflare.com/client/v4/graphql');
    assert.equal(sent.init.redirect,'error');
    assert.equal(sent.init.headers.authorization,'Bearer synthetic');
    const {variables,query}=JSON.parse(sent.init.body);
    assert.deepEqual(variables,{id:'fixture',from:'2026-12-21T00:00:00Z',to:'2026-12-21T04:59:59Z'});
    assert.ok(query.includes('$from: Time!, $to: Time!'));
    assert.ok(query.includes('workersInvocationsAdaptive(limit: 1, filter: {datetime_geq: $from, datetime_lt: $to})'));
    assert.doesNotMatch(query,/\bdate_geq\b/);
  }
});

test('midnight preflight has a nonempty interval and never queries the future',async()=>{
  let bounds;
  const ok=await canReadAnalytics(env,async (_,init)=>{
    bounds=JSON.parse(init.body).variables;
    return Response.json(result([]));
  },new Date('2027-01-01T00:00:00.500Z'));
  assert.equal(ok,true);
  assert.deepEqual(bounds,{id:'fixture',from:'2026-12-31T23:59:59Z',to:'2027-01-01T00:00:00Z'});
});

test('HTTP, GraphQL partial errors, missing accounts, invalid JSON and timeouts all skip installation',async()=>{
  const valid=result([]);
  for (const send of [async()=>new Response(null,{status:403}),async()=>Response.json({...valid,errors:[{message:'denied'}]}),
    async()=>Response.json({data:{viewer:{accounts:[]}}}),async()=>Response.json(result(null)),async()=>Response.json(result([{}])),
    async()=>new Response('not json'),async()=>{throw Error('timeout');}]) {
    let calls=0;
    assert.equal(await canReadAnalytics(env,async()=>{calls++;return send();}),false);
    assert.equal(calls,1,'never retry a rejected dedicated token with the deployment credential');
  }
  assert.equal(await canReadAnalytics({},async()=>{throw Error('unexpected');}),false);
});

test('deploy resolves token and account independently and gates both puts behind the probe',()=>{
  const yaml=readFileSync(new URL('../../.github/workflows/deploy.yml',import.meta.url),'utf8');
  const step=yaml.split('      - name: Verify and install Cloudflare analytics')[1].split('      - name:')[0];
  assert.ok(step.includes('CF_ANALYTICS_TOKEN: ${{ secrets.CF_ANALYTICS_TOKEN || secrets.CLOUDFLARE_API_TOKEN }}'));
  assert.ok(step.includes('CF_ANALYTICS_ACCOUNT: ${{ secrets.CF_ANALYTICS_ACCOUNT || vars.CF_ANALYTICS_ACCOUNT || secrets.CLOUDFLARE_ACCOUNT_ID }}'));
  assert.match(step,/if node \.\.\/scripts\/cf-analytics-preflight\.mjs; then[\s\S]*secret put CF_ANALYTICS_ACCOUNT[\s\S]*secret put CF_ANALYTICS_TOKEN[\s\S]*else\s+echo '::warning::.*Account Analytics:Read.*'\s+fi/);
  assert.match(step,/^        continue-on-error: true$/m);
  for(const name of ['account','token']) {
    assert.ok(step.includes('::warning::Cloudflare analytics '+name+' upload failed'));
  }
  assert.equal((yaml.match(/secret put CF_ANALYTICS_/g)||[]).length,2);
});
