import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createHandler, CUSTOM_TOOLS } from '../aggregator.mjs';
import { addExtraTools } from '../server.mjs';
import { loadSnapshot } from '../../scripts/gen-commands-doc.mjs';
import { registrationMaxBytes } from '../../worker/src/index.js';

test('run.sh registration with complete snapshot and runner schemas stays below half the default cap', async t => {
  addExtraTools();
  const snapshot = loadSnapshot();
  assert.ok(snapshot.tools.length > 0);
  assert.equal(snapshot.tools.length, snapshot.count);
  // Rehydrate the official tools/list wire format. Only its upstream is stubbed;
  // the aggregator performs the production merge with the actual runner schemas.
  const official = snapshot.tools.map(x => ({name:x.name,title:x.title,description:x.description,
    annotations:{title:x.title,readOnlyHint:x.read_only,destructiveHint:x.destructive},
    inputSchema:{type:'object',properties:x.properties,required:x.required}}));
  const runnerKey = 'registration-size-fixture';
  const handler = createHandler({runnerKey, tools:{}, callOfficialImpl:async (_url,_token,msg) => ({jsonrpc:'2.0',id:msg.id,result:{tools:official}})});
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list',params:{}}))]),
    {url:'/mcp',method:'POST',headers:{'x-runner-key':runnerKey}});
  let response;
  await handler.http(req,{writeHead(status){assert.equal(status,200);},end(data){response=JSON.parse(data);}});
  const {tools} = response.result;
  const expected = new Set([...official,...CUSTOM_TOOLS].map(x => x.name));
  assert.ok(tools.length > official.length && tools.length <= 512);
  assert.equal(tools.length,expected.size);
  for (const tool of tools) {
    assert.ok(expected.delete(tool.name),tool.name);
    assert.match(tool.name,/^[A-Za-z0-9_.-]{1,128}$/);
    assert.ok(tool.inputSchema,tool.name);
  }
  const cap = registrationMaxBytes({});
  assert.equal(cap,4194304);
  for (const route of [{url:'https://registration-fixture-tunnel.trycloudflare.com'},{transport:'vpc',slot:'h'}]) {
    // jq -n writes two-space indented JSON with a trailing LF (runner/run.sh).
    const body = JSON.stringify({...route,run_id:'9'.repeat(20),role:'a',caps:['unwrap','tasks','files'],tools},null,2)+'\n';
    const bytes = Buffer.byteLength(body,'utf8');
    t.diagnostic(`${route.transport || 'quick'} register.json: ${tools.length} tools, ${bytes} bytes, cap ${cap}`);
    assert.ok(bytes < cap/2, `registration ${bytes} bytes must stay below ${cap/2}`);
  }
});
