import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHandler,runnerMcpMaxBytes} from '../aggregator.mjs';
import {Readable} from 'node:stream';

test('runner MCP cap: decimal bytes from 1 through 64 MiB, fallback 8 MiB',()=>{
  for(const raw of ['',undefined,'off','1e3','1.5','-1','0','67108865']) assert.equal(runnerMcpMaxBytes({RUNNER_MCP_MAX_BYTES:raw}),8388608);
  for(const raw of ['1','67108864']) assert.equal(runnerMcpMaxBytes({RUNNER_MCP_MAX_BYTES:raw}),Number(raw));
});

test('runner automatic limit follows Worker settings, with 1 MiB margin, floor and off',()=>{
  const MiB=1048576;
  for(const [setting,expected] of [['1',8],['7',8],['8',9],['12',13],['100',101],['101',8],['off',Infinity],[' NONE ',Infinity],['unlimited',Infinity]]) {
    assert.equal(runnerMcpMaxBytes({MCP_MAX_BODY_MB:setting}),expected*MiB,setting);
  }
  assert.equal(runnerMcpMaxBytes({MCP_MAX_BODY_MB:'20',RUNNER_MCP_MAX_BYTES:'invalid'}),21*MiB);
  assert.equal(runnerMcpMaxBytes({MCP_MAX_BODY_MB:'off',RUNNER_MCP_MAX_BYTES:'1234'}),1234);
});

test('runner checks auth first and caps both declared and chunked MCP bytes before dispatch',async()=>{
  const runnerKey='fixture-only-not-a-real-key', body=Buffer.from('{"method":"ping"}');
  const old=process.env.RUNNER_MCP_MAX_BYTES;
  let handler;
  try {
    process.env.RUNNER_MCP_MAX_BYTES=String(body.length);
    handler=createHandler({runnerKey,tools:{}});
  } finally {
    if(old===undefined) delete process.env.RUNNER_MCP_MAX_BYTES; else process.env.RUNNER_MCP_MAX_BYTES=old;
  }
  async function send(chunks,headers={}) {
    const req=Object.assign(Readable.from(chunks),{method:'POST',url:'/mcp',headers:{'x-runner-key':runnerKey,...headers}});
    let status;
    await handler.http(req,{writeHead(n){status=n;},end(){}});
    return status;
  }
  assert.equal(await send([body]),202);
  assert.equal(await send([body],{'content-length':'999','x-runner-key':'wrong'}),401);
  assert.equal(await send([body],{'content-length':'999'}),413);
  assert.equal(await send([body,Buffer.from(' ')]),413);
  assert.equal(await send([body,Buffer.from(' ')],{'content-length':'1'}),413);
  assert.equal(await send([Buffer.from('{')]),400);
});

test('Git E2E infra notes produce a visible Actions warning',()=>{
  const src=readFileSync(new URL('../e2e-git.mjs',import.meta.url),'utf8');
  assert.match(src,/infra\.push\(message\);console\.warn\(`::warning title=Git E2E setup::\$\{message\}`\)/);
});
