import test from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { makeExtraTools } from '../extra-tools.mjs';
import { buildZip } from '../folder-tools.mjs';
import { gitBlobSha, makeGh, sha256 } from '../aggregator.mjs';
delete process.env.HOUSEKEEPING_ALLOW_UNARCHIVED;
delete process.env.LOG_KEEP_REPO;

process.env.ALLOWED_OWNERS = 'me';
process.env.HOUSEKEEPING_BACKUP_REPO = 'me/store';
const zip = buildZip([{ name: 'job.txt', data: Buffer.from('ok'), unixMode: 0o100644 }]);
const args = { owner: 'me', repo: 'src', confirm: 'me/src', keep_latest: 0, dry_run: false };
function fake({ failures = {}, limit, corrupt, publicRepo, changed, rejectCommit, attempts = 1, body = zip, onCommit, sleep = async () => {}, gone, resolveArchive, intercept, live } = {}) {
  const downloads = [];
  const events = [], files = new Map(), rows = [];
  const runs = [3, 2, 1].map(id => ({ id, run_attempt: attempts, status: 'completed', created_at: '2026-12-01T00:00:00Z' }));
  const gh = async (method, url) => {
    if (url.includes('/runs?')) return { data: { workflow_runs: runs, total_count: 3 } };
    if (url === '/repos/me/store') return { data: { private: !publicRepo } };
    const id = Number(url.match(/runs\/(\d+)/)?.[1]);
    if (gone === 'artifacts' && id === 3 && url.includes('/artifacts?')) throw Object.assign(new Error('gone'), { status: 404 });
    if (gone === method && id === 3 && !url.includes('/attempts/')) {
      if (method === 'DELETE') return { status: 404 };
      throw Object.assign(new Error('gone'), { status: 404 });
    }
    if (method === 'DELETE') { events.push(`delete ${id}`); return { status: 204 }; }
    if (url.includes('/git/blobs/')) return [...files.values()].find(b => url.endsWith(gitBlobSha(b)));
    if (url.includes('/artifacts?')) return { data: { artifacts: [{ id: 21 }] } };
    if (url.endsWith('/logs')) {
      downloads.push(url);
      const code = failures[url];
      if (code) throw Object.assign(new Error('download'), { status: code });
      if (failures[id]) throw Object.assign(new Error('download'), { status: failures[id] });
      return body;
    }
    if (id) return { data: { ...runs.find(r => r.id === id), run_attempt: changed ? attempts + 1 : attempts } };
    const [path, ref] = url.split('/contents/')[1].split('?ref=');
    if (ref === 'base' || ref === 'main') return { data: [...files].map(([p, b]) => ({ type: 'file', sha: gitBlobSha(b), name: p.split('/').pop() })) };
    assert.equal(ref, 'saved');
    events.push('verify');
    return corrupt ? Buffer.from('wrong') : files.get(path);
  };
  const commit = async (_, { build }) => {
    if (rejectCommit) throw new Error('failed');
    for (const { path, bytes } of await build('base')) {
      assert.match(path, /^actions-logs\/me\/src\/2026-12\/part-\d{4}\.(zip|jsonl)$/);
      assert.ok(!files.has(path));
      files.set(path, bytes);
      if (path.endsWith('.jsonl')) rows.push(...bytes.toString().trim().split('\n').map(s => JSON.parse(s)));
      else assert.ok(bytes.length < (limit || 95000000));
    }
    events.push('commit');
    onCommit?.();
    return { commit: 'saved' };
  };
  const tools = makeExtraTools({ gh:intercept?((...a)=>intercept(gh,...a)):gh, sleep, archiveOptions: { limit, commit, live },resolveArchive });
  return { clean: opts => tools.actions_cleanup({ ...args, ...opts }), events, rows, files, downloads };
}

test('commit and verify both files before deleting; only 410 counts as expired', async () => {
  const f = fake({ failures: { 2: 410, 1: 404 } });
  const result = await f.clean();
  assert.deepEqual(f.events, ['commit', 'verify', 'verify', 'delete 3', 'delete 2']);
  assert.equal(f.rows[0].sha256, sha256(zip));
  assert.equal(f.rows[0].bytes, zip.length);
  assert.equal(f.rows[1].logs, 'expired');
  assert.deepEqual(result.logs_missing, [1]);
  assert.deepEqual(result.errored, []);
  assert.equal(result.errors.length, 0);
});
test('size includes ZIP headers and strict boundary; no overwrite', async () => {
  const f = fake({ limit: 22 + 2 * (zip.length + 90) });
  assert.equal((await f.clean()).deleted_runs, 3);
  assert.equal(f.files.size, 6);
});
test('rollover uses verified previous manifest and matching ZIP, not the manifest alone',async()=>{
  const first=fake();
  await first.clean();
  const target=process.env.HOUSEKEEPING_BACKUP_REPO;
  const history=process.env.HOUSEKEEPING_BACKUP_REPO_OLD;
  try {
    process.env.HOUSEKEEPING_BACKUP_REPO='me/next';
    process.env.HOUSEKEEPING_BACKUP_REPO_OLD=target;
    const calls=[];
    const gh=async(method,url)=>{
      if(url.includes('/runs?'))return {data:{total_count:1,workflow_runs:[{id:3,status:'completed',run_attempt:1,created_at:'2026-12-01'}]}};
      if(url.endsWith('/runs/3')) {calls.push(method);return {status:200,data:{status:'completed',run_attempt:1}};}
      if(url.endsWith('/logs')) {calls.push('download');throw Object.assign(Error(),{status:404});}
      if(url.includes('/git/blobs/'))return [...first.files.values()].find(b=>url.endsWith(gitBlobSha(b)));
      if(url.includes('/contents/'))return {data:url.includes('/next/')?[]:[...first.files].map(([p,b])=>({type:'file',name:p.split('/').pop(),sha:gitBlobSha(b)}))};
      return {data:{private:true}};
    };
    const tools=makeExtraTools({gh});
    assert.equal((await tools.actions_cleanup(args)).deleted_runs,1);
    assert.deepEqual(calls,['GET','DELETE']);
    first.files.delete([...first.files.keys()].find(p=>p.endsWith('.zip')));
    assert.equal((await tools.actions_cleanup(args)).deleted_runs,0);
    assert.deepEqual(calls.slice(2),['download','GET']);
  } finally {
    process.env.HOUSEKEEPING_BACKUP_REPO=target;
    if(history===undefined)delete process.env.HOUSEKEEPING_BACKUP_REPO_OLD;
    else process.env.HOUSEKEEPING_BACKUP_REPO_OLD=history;
  }
});
test('known archive runs across five groups use one resolution and one listing per repository per month',async()=>{
  const calls={resolve:0,current:0,old:0,lists:0,downloads:0};
  const runs=Array.from({length:60},(_,i)=>({id:i+1,status:'completed',created_at:'2026-12-01',run_attempt:1}));
  const part='e'.repeat(40);
  const bytes=Buffer.from(runs.map(r=>JSON.stringify({run_id:r.id,run_attempt:1,record:r,part_blob_sha:part,logs:'expired'})).join('\n'));
  const live={resolve:async()=>{calls.resolve++;return {repo:'me/new',old:['me/old']};}};
  const gh=async(method,url)=>{
    if(url.includes('/runs?'))return {data:{workflow_runs:runs,total_count:runs.length}};
    if(url.endsWith('/logs'))calls.downloads++;
    if(url.includes('/actions/runs/'))return {status:200,data:{status:'completed',run_attempt:1}};
    if(url.includes('/git/blobs/'))return bytes;
    if(url.includes('/contents/')) {
      calls.lists++;
      return {data:url.includes('/new/')?[]:[{type:'file',name:'part-0001.zip',sha:part},
        {type:'file',name:'part-0001.jsonl',sha:gitBlobSha(bytes)}]};
    }
    calls[url.endsWith('/new')?'current':'old']++;
    return {data:{private:true}};
  };
  const result=await makeExtraTools({gh,sleep:async()=>{},archiveOptions:{live}}).actions_cleanup({...args,max_deletes:60});
  assert.equal(result.deleted_runs,60);
  assert.deepEqual(calls,{resolve:1,current:1,old:1,lists:2,downloads:0});
});
test('a rollover between commit and verification only affects the next group',async()=>{
  const {archiveGroups}=await import('../housekeeping-archive.mjs');
  let current='old';
  const files=new Map(),writes=[],reads=[];
  const live={resolve:async()=>({repo:'me/'+current,old:[]})};
  const gh=async(_,url)=>{
    if(url.endsWith('/logs'))return zip;
    if(!url.includes('/contents/'))return {data:{private:true}};
    if(!url.endsWith('?ref=saved'))return {data:[]};
    reads.push(url.split('/')[3]);return files.get(url.split('/contents/')[1].split('?')[0]);
  };
  const commit=async(_,opts)=>{
    writes.push(opts.repo);
    for(const f of await opts.build('head'))files.set(f.path,f.bytes);
    current='new';return {commit:'saved'};
  };
  const runs=[12,11].map(id=>({id,run_attempt:1,created_at:`2026-${id}-01`}));
  const out={errors:[],archived_logs:0,expired_logs:0};
  const queue=archiveGroups(gh,{owner:'me',repo:'old',branch:'main'},'me/src',runs,Date.now()+60000,out,{live,commit});
  for await(const item of queue)assert.equal(item.skip,false);
  assert.deepEqual(out.errors,[]);assert.deepEqual(writes,['old','new']);
  assert.deepEqual(reads,['old','old','new','new']);
});
test('commit, read-back, oversize or changed attempt failures prevent deletion', async () => {
  for (const options of [{ rejectCommit: true }, { corrupt: true }, { limit: 50 }, { changed: true }]) {
    const f = fake(options);
    assert.equal((await f.clean()).deleted_runs, 0);
    assert.ok(!f.events.some(s => s.startsWith('delete')));
  }
});
test('public sink refused; dry run has no side effects', async () => {
  const f = fake({ publicRepo: true });
  await f.clean({ dry_run: true });
  await assert.rejects(f.clean(), /private/);
  assert.deepEqual(f.events, []);
});
test('rate limits stop and delete budget returns resumable cursor', async () => {
  const f = fake({ failures: { 3: 429 } });
  assert.ok((await f.clean()).stopped);
  assert.deepEqual(f.events, []);
  const batch = await fake().clean({ max_deletes: 1 });
  assert.equal(batch.below_run_id, 3);
  assert.equal(batch.deleted_runs, 1);
  assert.equal(batch.done, false);
});

test('all attempts must verify, including across part boundaries', async () => {
  const f = fake({ attempts: 2, limit: 22 + 2 * (zip.length + 90) });
  assert.equal((await f.clean({ max_deletes: 1 })).deleted_runs, 1);
  assert.deepEqual(f.downloads, [1, 2].map(n => `/repos/me/src/actions/runs/3/attempts/${n}/logs`));
  assert.deepEqual(f.rows.map(r => r.logs), ['3-1.zip', '3-2.zip']);
  assert.deepEqual(f.events, ['commit', 'verify', 'verify', 'commit', 'verify', 'verify', 'delete 3']);
  const bad = fake({ attempts: 2, failures: { '/repos/me/src/actions/runs/3/attempts/2/logs': 404 } });
  const result = await bad.clean({ max_deletes: 1 });
  assert.equal(result.deleted_runs, 0);
  assert.deepEqual(result.logs_missing, [3]);
});

test('drain verified group after deadline, never re-download archived attempts', async t => {
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  const f = fake({ onCommit: () => { now += 90000; } });
  assert.equal((await f.clean()).deleted_runs, 3);
  assert.equal((await f.clean()).deleted_runs, 3);
  assert.equal(f.downloads.length, 3);
  assert.equal(f.files.size, 2);
});

test('logs_artifacts verifies before deleting artifacts or logs; repeat uses manifests', async () => {
  const f = fake();
  const result = await f.clean({ mode: 'logs_artifacts' });
  assert.equal(result.deleted_logs, 3);
  assert.equal(result.deleted_artifacts, 3);
  assert.deepEqual(f.events.slice(0, 3), ['commit', 'verify', 'verify']);
  await f.clean({ mode: 'logs_artifacts' });
  assert.equal(f.downloads.length, 3);
  assert.equal(f.files.size, 2);
});

test('invalid or truncated downloads retain source; permission failure throws immediately', async () => {
  for (const body of [Buffer.from('not a zip'), zip.subarray(0, -1)]) {
    const f = fake({ body });
    const result = await f.clean();
    assert.equal(result.deleted_runs, 0);
    assert.deepEqual(result.errored, [3,2,1]);
    assert.deepEqual(f.events, []);
  }
  await assert.rejects(fake({ failures: { 3: 403 } }).clean(), /403/);
  await assert.rejects(fake({ failures: { 3: 401 } }).clean(), e => e.status===401);
});

test('attempt and recheck failures report parent run IDs; retries still require verification',async()=>{
  const f=fake({attempts:2,failures:{'/repos/me/src/actions/runs/2/attempts/2/logs':502}});
  const first=await f.clean();
  assert.deepEqual(first.errored,[2]);
  assert.equal(first.deleted_runs,2);
  assert.deepEqual((await f.clean({retry_run_ids:first.errored})).errored,[2]);
  assert.ok(!f.events.includes('delete 2'));
  const changed=await fake({changed:true}).clean({retry_run_ids:[3,2],keep_latest:1});
  assert.deepEqual(changed.errored,[2]);
  assert.equal(changed.deleted_runs,0);
});

test('no client-side opt-out in either mode, even with no backup configured', async () => {
  for (const mode of ['runs', 'logs_artifacts']) {
    await assert.rejects(fake().clean({ mode, archive_logs: false }), /Deletion refused/);
    delete process.env.HOUSEKEEPING_BACKUP_REPO;
    try { await assert.rejects(fake().clean({ mode }), /Deletion refused/); }
    finally { process.env.HOUSEKEEPING_BACKUP_REPO = 'me/store'; }
  }
});

test('unarchived deadline inside spacing gap is not a rate limit and retains the cursor', async t => {
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  process.env.HOUSEKEEPING_ALLOW_UNARCHIVED = 'on';
  try {
    const f = fake({ resolveArchive:async()=>null, sleep: async () => { now += 90000; } });
    const result = await f.clean({ archive_logs: false });
    assert.equal(result.deleted_runs, 1);
    assert.equal(result.stopped, undefined);
    assert.equal(result.remaining, 2);
  } finally { delete process.env.HOUSEKEEPING_ALLOW_UNARCHIVED; }
});

test('raw streaming cap rejects oversized downloads', async () => {
  const gh = makeGh('fake', async () => new Response(zip));
  await assert.rejects(gh('GET', '/fake', undefined, { raw: true, maxRawBytes: zip.length - 1 }), /size limit/);
  assert.deepEqual(await gh('GET', '/fake', undefined, { raw: true, maxRawBytes: zip.length }), zip);
});

for (const state of ['missing', 'changed']) {
  test(`manifest cannot authorize deletion with a ${state} ZIP part`, async () => {
    const f = fake();
    await f.clean({ max_deletes: 1 });
    const part = [...f.files.keys()].find(path => path.endsWith('.zip'));
    if (state === 'missing') f.files.delete(part);
    else f.files.set(part, Buffer.from('different blob'));
    f.events.length = 0;
    await f.clean({ max_deletes: 1 });
    assert.equal(f.downloads.length, 2);
    assert.equal(f.downloads[1], f.downloads[0]);
    assert.deepEqual(f.events, ['commit', 'verify', 'verify', 'delete 3']);
  });
}

test('artifact drain stops in the gap at the grace limit; resume needs no new ZIPs', async t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const f = fake({ onCommit: () => { now = 99000; }, sleep: async ms => { now += ms; } });
  const options = { mode: 'logs_artifacts', time_budget_ms: 90000 };
  const first = await f.clean(options);
  assert.equal(first.deleted_artifacts, 1);
  assert.equal(first.deleted_logs, 1);
  assert.equal(first.below_run_id, 3);
  assert.equal(first.remaining, 2);
  assert.equal(first.stopped, undefined);
  const next = await f.clean({ ...options, below_run_id: first.below_run_id });
  assert.equal(next.done, true);
  assert.equal(next.deleted_logs, 2);
  assert.equal(f.downloads.length, 3);
});

test('a partially drained run stays eligible for the next call', async t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const f = fake({ onCommit: () => { now = 14900; }, sleep: async ms => { now += ms; } });
  const options = { mode: 'logs_artifacts', time_budget_ms: 5000 };
  const first = await f.clean(options);
  assert.equal(first.deleted_artifacts, 1);
  assert.equal(first.deleted_logs, 0);
  assert.equal(first.remaining, 3);
  assert.equal(first.below_run_id, undefined);
  assert.equal(first.stopped, undefined);
  assert.equal((await f.clean(options)).done, true);
  assert.equal(f.downloads.length, 3);
});

test('already deleted at recheck or DELETE is complete, not a missing download or error', async () => {
  for (const gone of ['GET', 'DELETE']) {
    for (const mode of ['runs', 'logs_artifacts']) {
      const result = await fake({ gone }).clean({ mode });
      assert.deepEqual(result.errors, []);
      assert.deepEqual(result.logs_missing, []);
      assert.deepEqual(result.already_gone, gone === 'GET' ? { count: 1, ids: [3] } : { count: 0, ids: [] });
      assert.equal(result.done, true);
      assert.equal(mode === 'runs' ? result.deleted_runs : result.deleted_logs, 2);
    }
  }
});

test('artifact-list 404 counts the run once without deleting its logs or artifacts', async () => {
  const f = fake({ gone: 'artifacts' });
  const result = await f.clean({ mode: 'logs_artifacts' });
  assert.deepEqual(result.already_gone, { count: 1, ids: [3] });
  assert.deepEqual(result.logs_missing, []);
  assert.deepEqual(result.errors, []);
  assert.equal(result.deleted_logs, 2);
  assert.equal(result.deleted_artifacts, 2);
  assert.equal(result.done, true);
});

test('log 404 distinguishes vanished run from existing run with missing logs', async () => {
  for (const mode of ['runs', 'logs_artifacts']) {
    const f = fake({ gone: 'GET', failures: { 3: 404, 2: 404 } });
    const result = await f.clean({ mode });
    assert.deepEqual(result.already_gone, { count: 1, ids: [3] });
    assert.deepEqual(result.logs_missing, [2]);
    assert.deepEqual(result.errors, []);
    assert.equal(result.done, true);
    assert.equal(mode === 'runs' ? result.deleted_runs : result.deleted_logs, 1);
    assert.ok(!f.events.includes('delete 3') && !f.events.includes('delete 2'));
  }
});

test('already_gone counts beyond 50 but bounds the ID sample', async () => {
  const runs = Array.from({ length: 51 }, (_, i) => ({
    id: i + 1, status: 'completed', run_attempt: 1, created_at: '2026-12-01T00:00:00Z',
  }));
  const calls = [];
  const gh = async (method, url) => {
    calls.push(method);
    if (url.includes('/runs?')) return { data: { workflow_runs: runs, total_count: 51 } };
    if (url === '/repos/me/store') return { data: { private: true } };
    if (url.includes('/contents/')) return { status: 404 };
    throw Object.assign(new Error('gone'), { status: 404 });
  };
  const result = await makeExtraTools({ gh }).actions_cleanup({ ...args, max_deletes: 51 });
  assert.deepEqual(result.already_gone, { count: 51, ids: runs.map(r => r.id).reverse().slice(0, 50) });
  assert.deepEqual(result.logs_missing, []);
  assert.equal(result.done, true);
  assert.ok(calls.every(method => method === 'GET'));
});

// Run the actual workflow client, replacing fetch before import. No real network or credentials.
for (const failures of [2, 3]) {
  test(`cold archive lookup: ${failures} failures, at most two retries with unchanged arguments`, () => {
    const script = `
      let calls = 0;
      globalThis.fetch = async (_, init) => {
        const { name, arguments: args } = JSON.parse(init.body).params;
        let data = {};
        if(name==='github_api')data=args.path.includes('/actions/')?{workflow_runs:[]}:{private:true};
        if (name === 'actions_cleanup') {
          if (args.dry_run) data = { archive_version:2,metadata_scope:true };
          else {
            console.log('CALL:' + JSON.stringify(args));
            const cold = ++calls <= ${failures};
            data = { kept: [], skipped_not_completed: [], total_runs: 1, done: !cold,
              already_gone: { count: 1, ids: [987654321] },
              errors: cold ? ['Archive lookup, commit or verification failed; remaining runs retained'] : [] };
          }
        }
        return Response.json({ result: { content: [{ text: JSON.stringify(data) }] } });
      };
      await import(${JSON.stringify(new URL('../housekeeping.mjs', import.meta.url).href)});
    `;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8', timeout: 10000,
      env: { BACKUP_REPO:'me/store', WORKER_URL: 'https://example.invalid', TARGET: 'me/src', MCP_KEY: 'test-only-placeholder', DRY_RUN: 'false', RETRY_MS: '1' },
    });
    const calls = child.stdout.split('\n').filter(line => line.startsWith('CALL:'));
    assert.equal(calls.length, 3, child.stderr);
    assert.equal(new Set(calls).size, 1);
    assert.equal(child.status, failures === 2 ? 0 : 1, child.stdout + child.stderr);
    if (failures === 2) {
      assert.equal(child.stdout.match(/already_gone: 3/g)?.length, 1);
      assert.doesNotMatch(child.stdout, /987654321/);
    }
  });
}
