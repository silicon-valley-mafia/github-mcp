import test from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { makeExtraTools } from '../extra-tools.mjs';
import { buildZip } from '../folder-tools.mjs';
import { gitBlobSha, makeGh, sha256 } from '../aggregator.mjs';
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

test('runs: lost commit response at hard deadline retains group; reconcile from matching live parts', async t => {
  let now=100;
  t.mock.method(Date,'now',()=>now);
  const f=fake({onCommit:()=>{now+=90000;}});
  const first=await f.clean();
  assert.equal(first.done,false);
  assert.equal(first.deadline_reached,true);
  assert.equal(first.remaining,3);
  assert.deepEqual(first.processed_ids,[]);
  assert.deepEqual(f.events,['commit']);
  assert.equal((await f.clean()).deleted_runs,3);
  assert.equal(f.downloads.length,3);
  assert.equal(f.files.size,2);
});

test('runs: timeout in read-back cannot authorize delete or reuse a changed ZIP',async t=>{
  let now=0, expire=true;
  t.mock.method(Date,'now',()=>now);
  const f=fake({intercept:async(gh,m,url,b,o)=>{
    assert.ok(o.signal instanceof AbortSignal);
    if(expire && url.includes('?ref=saved')) { now=80001; expire=false; }
    return gh(m,url,b,o);
  }});
  const first=await f.clean();
  assert.equal(first.remaining,3);
  assert.deepEqual(f.events,['commit','verify']);
  f.files.set([...f.files.keys()].find(p=>p.endsWith('.zip')),Buffer.from('changed'));
  assert.equal((await f.clean()).deleted_runs,3);
  assert.equal(f.downloads.length,6);
  assert.deepEqual(f.events.slice(2,5),['commit','verify','verify']);
});

test('runs: hard deadline during second recheck resumes there, not after pending group',async t=>{
  let now=0;
  t.mock.method(Date,'now',()=>now);
  const f=fake({intercept:async(gh,m,url,b,o)=>{
    if(m==='GET' && url.endsWith('/runs/2'))now=80000;
    if(m==='DELETE')assert.ok(o.signal instanceof AbortSignal);
    return gh(m,url,b,o);
  }});
  const first=await f.clean();
  assert.deepEqual(first.processed_ids,[3]);
  assert.equal(first.remaining,2);
  const next=await f.clean({below_run_id:first.below_run_id,below_created_at:first.below_created_at});
  assert.deepEqual(next.processed_ids,[2,1]);
  assert.deepEqual(f.events.slice(-3),['delete 3','delete 2','delete 1']);
  assert.equal(f.downloads.length,3);
});

test('logs_artifacts: retry across 3,001 rows and a split second; fresh keep is global',async()=>{
  const rows=Array.from({length:3001},(_,i)=>({id:9000-i,status:'completed',run_attempt:1,
    created_at:new Date(Date.UTC(2026,11,15)-1000*i).toISOString()}));
  rows[3000].created_at=rows[2999].created_at;
  rows[3000].id=9900; // older but larger ID, hidden behind the last page
  const searches=[];
  const f=fake({intercept:async(gh,m,url,b,o)=>{
    if(url.includes('/runs?')) {
      const q=new URLSearchParams(url.split('?')[1]),at=q.get('created'),page=Number(q.get('page'));
      if(at)searches.push(at);
      const list=at ? rows.filter(r=>Date.parse(r.created_at)<=Date.parse(at.slice(2))) : rows;
      return {data:{total_count:list.length,workflow_runs:list.slice((page-1)*50,page*50)}};
    }
    if(url.endsWith('/runs/9900'))return {data:rows.at(-1)};
    if(url.includes('/artifacts?'))return {data:{artifacts:[]}};
    return gh(m,url,b,o);
  }});
  const options={mode:'logs_artifacts',keep_latest:2,retry_run_ids:[9000,9900],backed_attempts:['9000:1','9900:1']};
  const first=await f.clean(options);
  assert.equal(first.done,false);
  assert.deepEqual(first.processed_ids,[]);
  assert.equal(first.below_run_id,rows[2998].id);
  rows.unshift({...rows[0],id:10001,created_at:'2026-12-16T00:00:00Z'});
  const next=await f.clean({...options,below_run_id:first.below_run_id,below_created_at:first.below_created_at});
  assert.deepEqual(searches,['<='+rows[2998].created_at.replace('.000Z','Z')]); // T+1 after unshift
  assert.deepEqual(next.kept,[10001,9000]);
  assert.deepEqual(next.processed_ids,[9900]);
  assert.equal(next.deleted_logs,1);
  assert.equal(next.done,true);
});

for (const inclusive of [false,true]) test(`creation overlap with ${inclusive?'inclusive':'exclusive'} server keeps smaller IDs at T only`,async()=>{
  const at='2026-12-01T00:00:00Z';
  const rows=[{id:1,created_at:'2026-12-01T00:00:01Z'},
    ...[9,8,7].map(id=>({id,created_at:at})),{id:11,created_at:'2026-11-30T23:59:59Z'}];
  const f=fake({intercept:async(_,method,url)=>{
    assert.equal(method,'GET');
    const filter=new URLSearchParams(url.split('?')[1]).get('created');
    assert.equal(filter,'<=2026-12-01T00:00:01Z');
    const bound=filter.slice(2);
    const selected=rows.filter(r=>inclusive ? r.created_at<=bound : r.created_at<bound);
    return {data:{total_count:selected.length,workflow_runs:selected.map(r=>({...r,status:'completed',run_attempt:1}))}};
  }});
  const result=await f.clean({mode:'logs_artifacts',dry_run:true,below_created_at:at,below_run_id:8});
  assert.deepEqual(result.would_delete.map(r=>r.id),[7,11]);
  assert.equal(result.done,true);
});

test('repeated Actions listing fails closed before any write',async()=>{
  const f=fake({intercept:async()=>({data:{total_count:4000,workflow_runs:[{id:7,created_at:'2026-12-15T00:00:00Z'}]}})});
  await assert.rejects(f.clean({mode:'logs_artifacts'}),/no progress/);
  assert.deepEqual(f.events,[]);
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
  const f = fake({ resolveArchive:async()=>null, sleep: async () => { now += 90000; } });
  const result = await f.clean({ archive_logs: false });
  assert.equal(result.deleted_runs, 1);
  assert.equal(result.stopped, undefined);
  assert.equal(result.remaining, 2);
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

import {backupRuns} from '../housekeeping-backup.mjs';
import {cleanupAudit} from '../audit.mjs';

test('short backup pages, new arrival and late completion cannot expand the committed snapshot',async()=>{
  const pages=[[2],[1,3]],writes=[];
  const callTool=async(name,a)=>{
    if(name==='commit_files'){writes.push(a.files[0].text);return {data:{written:true}};}
    return {data:{total_count:3,workflow_runs:pages.shift().map(id=>({id,run_attempt:1,status:id===3?'queued':'completed',created_at:`2026-12-0${id===3?1:id+1}`}))}};
  };
  const b=await backupRuns({callTool,owner:'me',repo:'src',backupRepo:'me/store',keep:1});
  assert.deepEqual(b.attempts,['1:1']);assert.equal(JSON.parse(writes[0]).id,1);
  const f=fake({intercept:async(gh,m,u,...rest)=>{
    const response=await gh(m,u,...rest);
    if(u.includes('/runs?')){response.data.workflow_runs=[{id:4,status:'completed',created_at:'2026-12-10',run_attempt:1},...response.data.workflow_runs];response.data.total_count=4;}
    return response;
  }});
  const d=await f.clean({keep_latest:1,backed_attempts:b.attempts});
  assert.deepEqual(d.processed_ids,[1]);assert.equal(d.deleted_runs,1);assert.equal(f.rows[0].record.id,1);
  assert.equal((await f.clean({backed_attempts:['1:2'],retry_run_ids:[1]})).deleted_runs,0);
  assert.equal((await f.clean({backed_attempts:[]})).deleted_runs,0);
});
for(const mode of ['runs','logs_artifacts'])test(`${mode}: rerun during pacing blocks run-wide deletion`,async()=>{
  let rerun=false;const deleted=[];
  const f=fake({sleep:async()=>{rerun=true;},intercept:async(gh,m,u,...rest)=>{
    if(m==='GET' && rerun && /\/runs\/\d+$/.test(u))return {data:{status:'completed',run_attempt:2}};
    if(m==='DELETE')deleted.push(u);
    return gh(m,u,...rest);
  }});
  const result=await f.clean({mode});
  assert.equal(result.deleted_logs,0);assert.equal(result.deleted_runs,mode==='runs'?1:0);
  assert.equal(result.failure_reasons[mode==='runs'?2:3],'recheck:changed');
  assert.ok(!deleted.some(u=>u.endsWith('/logs')));
});
for(const budget of [100,150])test(`101 artifacts, budget ${budget}: never advance past unfinished run`,async()=>{
  const ids=Array.from({length:101},(_,i)=>i+1),events=[];
  const f=fake({intercept:async(gh,m,u,...rest)=>{
    if(u.includes('/artifacts?'))return {data:{total_count:ids.length,artifacts:ids.slice(0,100).map(id=>({id}))}};
    if(m==='DELETE'){
      if(u.endsWith('/logs'))events.push(ids.length);
      else assert.equal(Number(u.split('/').pop()),ids.shift());
      return {status:204};
    }
    return gh(m,u,...rest);
  }});
  const opts={mode:'logs_artifacts',max_deletes:budget,retry_run_ids:[3]};
  const first=await f.clean(opts);
  if(budget===100){assert.equal(first.done,false);assert.equal(first.below_run_id,undefined);assert.deepEqual(events,[]);assert.equal((await f.clean(opts)).done,true);}
  assert.deepEqual(events,[0]);assert.equal(ids.length,0);
});
test('canonical empty ZIP needs matching job evidence and verified metadata',async()=>{
  for(const ran of [true,false]){
    const f=fake({body:Buffer.from('504b0506'+'00'.repeat(18),'hex'),intercept:(gh,m,u,...rest)=>u.includes('/jobs?')?
      {data:{total_count:1,jobs:[{run_attempt:1,status:'completed',conclusion:'cancelled',steps:ran?[{}]:[],runner_id:ran?1:null}]}}:gh(m,u,...rest)});
    const result=await f.clean();assert.equal(result.deleted_runs,ran?0:3);
    if(ran)assert.equal(result.failure_reasons[3],'log_download:empty_unconfirmed');
    else assert.ok(f.rows.every(r=>r.bytes===22 && r.record.id===r.run_id));
  }
});
test('pinned destination change on month refresh retains next group',async()=>{
  let current='me/store';
  const f=fake({live:{resolve:async()=>({repo:current,old:[]})},onCommit:()=>{current='me/other';},intercept:async(gh,m,u,...rest)=>{
    const response=await gh(m,u,...rest);
    if(u.includes('/runs?'))response.data.workflow_runs[2].created_at='2026-11-01';
    return response;
  }});
  const d=await f.clean({backup_repo:'me/store'});assert.equal(d.destination_changed,true);
  assert.equal(d.done,false);assert.ok(!f.events.includes('delete 1'));
  assert.equal((await f.clean({backup_repo:'me/store'})).destination_changed,true);
});
test('audit marks partial results with counts and no raw failure details',()=>{
  const reply=d=>JSON.stringify({result:{content:[{text:JSON.stringify(d)}]}});
  const a=cleanupAudit(reply({errored:[1,2],errors:['private text']}));
  assert.equal(a.outcome,'partial');assert.match(a.msg,/failed_runs=2/);assert.doesNotMatch(a.msg,/private/);
  assert.equal(cleanupAudit(reply({errored:[],errors:[]})),null);
});

const canonicalEmpty=Buffer.from('504b0506'+'00'.repeat(18),'hex');
const inherited={run_attempt:1,status:'completed',steps:[{name:'prior'}],runner_id:42,conclusion:'success'};
const current={run_attempt:2,status:'completed',steps:[],runner_id:null,conclusion:'cancelled',name:'private-fixture'};
function emptyRerun(jobsReply){
  return fake({attempts:2,intercept:async(gh,method,url,...rest)=>{
    if(url.endsWith('/attempts/2/logs'))return canonicalEmpty;
    if(url.endsWith('/attempts/2/jobs?per_page=100'))return jobsReply();
    return gh(method,url,...rest);
  }});
}
const page=(jobs,total_count=jobs.length)=>({status:200,data:{jobs,total_count}});
for(const [name,reply] of [
  ['zero jobs without fresh run proof',()=>page([])],
  ['inherited only',()=>page([inherited])],
  ['more pages',()=>page(Array(100).fill(current),101)],
  ['oversized reply',()=>page(Array(101).fill(current))],
  ['jobs call failed',()=>{throw Object.assign(Error('private-fixture'),{status:410});}],
  ['jobs rate limit',()=>{throw Object.assign(Error('private-fixture'),{status:429});}],
  ['HTTP error with plausible body',()=>({...page([current]),status:500})],
  ['future attempt',()=>page([current,{...current,run_attempt:3}])],
  ['invalid attempt',()=>page([current,{...current,run_attempt:0}])],
  ['current job has steps',()=>page([inherited,current,{...current,steps:[{}]}])],
  ['current job has runner',()=>page([inherited,current,{...current,runner_id:123}])],
  ['current job not completed',()=>page([current,{...current,status:'queued'}])],
  ['current job success',()=>page([current,{...current,conclusion:'success'}])]
])test(`empty ZIP retains source: ${name}`,async()=>{
  const f=emptyRerun(reply);
  const result=await f.clean({mode:'logs_artifacts',retry_run_ids:[3]});
  assert.deepEqual(result.errored,[3]);assert.equal(result.failure_reasons[3],'log_download:empty_unconfirmed');
  assert.equal(result.expired_logs,0);assert.equal(result.deleted_artifacts,0);assert.equal(result.deleted_logs,0);
  assert.ok(!f.events.some(s=>s.startsWith('delete')));
  assert.ok(!f.rows.some(row=>row.run_attempt===2));
  assert.doesNotMatch(JSON.stringify([result,f.rows]),/private-fixture/);
});

test('mixed attempts: verify and reuse evidence only for the current empty ZIP',async()=>{
  let requests=0;
  const f=emptyRerun(()=>{requests++;return page([inherited,current,{...current,conclusion:'skipped'},{...current,conclusion:'failure'}]);});
  const opts={retry_run_ids:[3]};
  assert.equal((await f.clean(opts)).deleted_runs,1);
  const [first,row]=f.rows;
  assert.equal(first.logs_empty_per_github,undefined);assert.equal(first.empty_evidence,undefined);
  assert.equal(row.run_attempt,2);assert.equal(row.logs_empty_per_github,true);
  assert.equal(row.bytes,22);assert.equal(row.sha256,sha256(canonicalEmpty));
  const {checked_at,...evidence}=row.empty_evidence;
  assert.equal(new Date(checked_at).toISOString(),checked_at);
  assert.deepEqual(evidence,{jobs_listed:4,jobs_this_attempt:3,never_started_jobs:3,inherited_jobs:[],conclusions:['cancelled','skipped','failure'],all_zero_steps:true,all_no_runner:true});
  assert.doesNotMatch(JSON.stringify(row),/private-fixture|prior/);
  assert.deepEqual(f.events,['commit','verify','verify','delete 3']);
  assert.equal((await f.clean(opts)).deleted_runs,1);assert.equal(requests,1);
});

test('legacy empty row without evidence must be rechecked, not reused',async()=>{
  let valid=true;
  const f=emptyRerun(()=>page(valid?[current]:[]));
  const opts={retry_run_ids:[3]};
  assert.equal((await f.clean(opts)).deleted_runs,1);
  const manifest=[...f.files.keys()].find(path=>path.endsWith('.jsonl'));
  const rows=f.files.get(manifest).toString().trim().split('\n').map(line=>JSON.parse(line));
  delete rows[1].empty_evidence;delete rows[1].logs_empty_per_github;
  f.files.set(manifest,Buffer.from(rows.map(row=>JSON.stringify(row)).join('\n')+'\n'));
  valid=false;f.events.length=0;
  const result=await f.clean(opts);
  assert.equal(result.deleted_runs,0);assert.equal(result.failure_reasons[3],'log_download:empty_unconfirmed');
  assert.deepEqual(f.events,[]);
});

function zeroFixture(options={}) {
  const reads=[],checks=[],runReads=[];
  const f=fake({body:canonicalEmpty,intercept:async(gh,method,url,...rest)=>{
    if(method==='GET' && url==='/repos/me/src/actions/runs/3/attempts/1/jobs?per_page=100') {
      reads.push(performance.now());
      if(options.rejectJobs || (reads.length===2 && options.secondError))throw Error('private-fixture');
      return (reads.length===1?options.first:options.second)??page([]);
    }
    if(method==='GET' && url==='/repos/me/src/actions/runs/3') {
      runReads.push(url);
      if(options.runError)throw Object.assign(Error('private-fixture'),{status:410});
      return {status:200,data:{id:3,status:'completed',run_attempt:1,conclusion:'cancelled',check_suite_id:725,
        created_at:'2026-01-01T00:00:00Z',run_started_at:'2026-12-01T00:00:00Z',...options.run}};
    }
    if(method==='GET' && url.includes('/check-suites/')) {
      checks.push(url);
      if(options.suiteError)throw Object.assign(Error('private-fixture'),{status:403});
      return options.suite??{status:200,data:{total_count:0,check_runs:[]}};
    }
    return gh(method,url,...rest);
  }});
  return {...f,reads,checks,runReads};
}
const onlyThree={retry_run_ids:[3]};
for(const conclusion of ['cancelled','skipped','startup_failure'])test(`zero-job proof: ${conclusion} with empty suite is archived and reusable`,async()=>{
  const f=zeroFixture({run:{conclusion}});
  const result=await f.clean(onlyThree);
  assert.equal(result.deleted_runs,1);assert.equal(result.archived_logs,1);
  assert.equal(f.reads.length,2);assert.ok(f.reads[1]-f.reads[0]>=1000);
  assert.deepEqual(f.checks,['/repos/me/src/check-suites/725/check-runs?filter=all']);
  assert.equal(f.runReads.length,2); // fresh evidence plus the independent pre-delete check
  assert.deepEqual(f.events,['commit','verify','verify','delete 3']);
  const [row]=f.rows;
  assert.equal(row.bytes,22);assert.equal(row.sha256,sha256(canonicalEmpty));
  assert.equal(row.logs_empty_per_github,true);assert.equal(row.zero_job_attempt,true);
  assert.equal(row.record.conclusion,conclusion);assert.equal(row.record.run_attempt,1);
  const {checked_at,...evidence}=row.empty_evidence;
  assert.equal(new Date(checked_at).toISOString(),checked_at);
  assert.deepEqual(evidence,{jobs_this_attempt:0,jobs_reads:2,check_runs:0,run_conclusion:conclusion});
  assert.equal((await f.clean(onlyThree)).deleted_runs,1);
  assert.equal(f.downloads.length,1);assert.equal(f.reads.length,2);assert.equal(f.checks.length,1);
});
for(const [name,opts] of [
  ['success',{run:{conclusion:'success'}}],['failure',{run:{conclusion:'failure'}}],
  ['still queued',{run:{status:'queued'}}],['rerun',{run:{run_attempt:2}}],['wrong run',{run:{id:4}}],
  ['no suite ID',{run:{check_suite_id:null}}],['run request failed',{runError:true}],
  ['first read non-200',{first:{...page([]),status:503}}],['first read incomplete',{first:page([],1)}],
  ['second read found job',{second:page([current])}],['second read error',{secondError:true}],
  ['second read non-200',{second:{...page([]),status:429}}],
  ['nonempty suite',{suite:{status:200,data:{total_count:1,check_runs:[{id:1}]}}}],
  ['inconsistent suite',{suite:{status:200,data:{total_count:0,check_runs:[{id:1}]}}}],
  ['suite request failed',{suiteError:true}]
])test(`zero-job proof retains source: ${name}`,async()=>{
  const f=zeroFixture(opts);
  const result=await f.clean({...onlyThree,mode:'logs_artifacts'});
  assert.deepEqual(result.errored,[3]);assert.equal(result.failure_reasons[3],'log_download:empty_unconfirmed');
  assert.equal(result.deleted_artifacts,0);assert.equal(result.deleted_logs,0);assert.equal(result.expired_logs,0);
  assert.deepEqual(f.events,[]);assert.deepEqual(f.rows,[]);assert.doesNotMatch(JSON.stringify(result),/private-fixture/);
});
test('zero-job manifest without complete evidence never authorizes reuse',async()=>{
  const opts={},f=zeroFixture(opts);
  assert.equal((await f.clean(onlyThree)).deleted_runs,1);
  const path=[...f.files.keys()].find(p=>p.endsWith('.jsonl'));
  opts.rejectJobs=true;f.events.length=0;
  for(const mutate of [r=>delete r.zero_job_attempt,r=>delete r.logs_empty_per_github,r=>delete r.empty_evidence,
    r=>r.empty_evidence.jobs_reads=1,r=>r.empty_evidence.check_runs=1,r=>r.empty_evidence.jobs_this_attempt=1,
    r=>r.empty_evidence.run_conclusion='success',r=>r.empty_evidence.checked_at='bad',r=>r.record.run_attempt=2]) {
    const row=structuredClone(f.rows[0]);mutate(row);f.files.set(path,Buffer.from(JSON.stringify(row)+'\n'));
    const result=await f.clean(onlyThree);
    assert.equal(result.deleted_runs,0);assert.equal(result.failure_reasons[3],'log_download:empty_unconfirmed');
  }
  assert.deepEqual(f.events,[]);
});

const matrixZip=buildZip(Array.from({length:5},(_,i)=>({
  name:i%2?`private-matrix-${i}/1_step.txt`:`${i}_private-matrix-${i}.txt`,
  data:Buffer.from('log'),unixMode:0o100644
})));
function copiedFixture(change=()=>{},options={}) {
  const originals=Array.from({length:5},(_,i)=>({id:100+i,run_id:3,run_attempt:1,status:'completed',
    conclusion:'success',name:`private-matrix-${i}`,runner_id:1000020700+i,
    steps:[{started_at:'2026-12-17T16:53:00Z',completed_at:'2026-12-17T16:54:00Z'},
      {started_at:'2026-12-17T16:54:00Z',completed_at:'2026-12-17T16:55:00Z'}]}));
  const stopped={...current,id:105,run_attempt:1,runner_id:0};
  const attempts=options.attempts||2;
  const jobs={1:[...originals,stopped],[attempts]:[...structuredClone(originals).map(j=>({...j,id:j.id+100,run_attempt:attempts})),
    {...stopped,id:205,run_attempt:attempts}]};
  change(jobs);
  const requests=[];
  const f=fake({body:matrixZip,...options,attempts,intercept:async(gh,method,url,...rest)=>{
    const m=url.match(/\/attempts\/(\d+)\/(jobs|logs)/);
    if(m){
      const n=Number(m[1]);requests.push(`${n}/${m[2]}`);
      if(m[2]==='jobs'){
        if(n<attempts)requests.push(f.events.join(','));
        if(n===1&&options.jobsError)throw Object.assign(Error('offline'),{status:410});
        return page(jobs[n]);
      }
      if(n===attempts||options.emptyFirst)return canonicalEmpty;
    }
    return gh(method,url,...rest);
  }});
  return {...f,requests,jobs};
}

test('50106602211: verify A1 before accepting 5 copied successes and a cancelled runner 0',async()=>{
  const f=copiedFixture();const r=await f.clean(onlyThree);
  assert.equal(r.deleted_runs,1);assert.equal(r.archived_logs,2);
  assert.deepEqual(f.requests,['1/logs','2/logs','2/jobs','1/jobs','commit,verify,verify']);
  assert.deepEqual(f.events,['commit','verify','verify','commit','verify','verify','delete 3']);
  const row=f.rows[1],e=row.empty_evidence;
  assert.equal(row.logs_empty_per_github,true);assert.equal(e.jobs_this_attempt,6);assert.equal(e.source_entries_verified,true);assert.equal(e.never_started_jobs,1);
  assert.deepEqual(e.conclusions,['cancelled']);assert.deepEqual(e.inherited_jobs,[{attempt:1,matched_by:'fingerprint',count:5,sha256:sha256(matrixZip)}]);
  assert.doesNotMatch(JSON.stringify(row),/private-matrix|10000207/);
  assert.equal((await f.clean(onlyThree)).deleted_runs,1);assert.equal(f.requests.length,5);
});
test('prefer job ID, with fingerprint fallback for the remaining copies',async()=>{
  const f=copiedFixture(j=>{j[2][0].id=j[1][0].id;});
  assert.equal((await f.clean(onlyThree)).deleted_runs,1);
  assert.deepEqual(f.rows[1].empty_evidence.inherited_jobs.map(g=>[g.matched_by,g.count]),[['id',1],['fingerprint',4]]);
});
test('49322130561: four A1 matches plus one A2 before A3',async()=>{
  const f=copiedFixture(j=>{j[2]=[{...j[1].splice(4,1)[0],id:304,run_attempt:2}];},{attempts:3});
  assert.equal((await f.clean(onlyThree)).deleted_runs,1);
  assert.deepEqual(f.rows[2].empty_evidence.inherited_jobs.map(g=>[g.attempt,g.count]),[[1,4],[2,1]]);
});
for(const runner_id of [0,null])test(`never-started failure accepts runner ${runner_id}`,async()=>{
  const f=fake({body:canonicalEmpty,intercept:(gh,m,u,...args)=>u.includes('/jobs?')?
    page([{...current,run_attempt:1,runner_id,conclusion:'failure'}]):gh(m,u,...args)});
  assert.equal((await f.clean(onlyThree)).deleted_runs,1);assert.equal(f.rows[0].empty_evidence.never_started_jobs,1);
});
for(const [label,change,options] of [
  ['earlier logs expired',undefined,{failures:{'/repos/me/src/actions/runs/3/attempts/1/logs':410}}],
  ['earlier ZIP empty',j=>{j[1]=[j[1][5]];},{emptyFirst:true}],
  ['earlier jobs unavailable',undefined,{jobsError:true}],
  ['last timestamp mismatch',j=>{j[2][3].steps[1].completed_at='2026-12-17T16:55:01Z';}],
  ['no earlier job',j=>{j[1].shift();}],['runner mismatch',j=>{j[2][1].runner_id++;}],
  ['name changed',j=>{j[2][0].name='other';}],['missing step time',j=>{delete j[2][0].steps[0].started_at;}],
  ['duplicate copy',j=>{j[2].push({...j[2][0],id:990});}],['wrong run',j=>{j[1][1].run_id=2;}]
])test(`empty rerun retained: ${label}`,async()=>{
  const f=copiedFixture(change,options);const r=await f.clean(onlyThree);
  assert.equal(r.failure_reasons[3],'log_download:empty_unconfirmed');assert.equal(r.deleted_runs,0);
  assert.ok(!f.rows.some(row=>row.run_attempt===2));assert.ok(!f.events.includes('delete 3'));
});
for(const option of ['corrupt','rejectCommit'])test(`unverified A1 cannot authorize A2: ${option}`,async()=>{
  const f=copiedFixture(undefined,{[option]:true});const r=await f.clean(onlyThree);
  assert.equal(r.deleted_runs,0);assert.ok(!f.requests.includes('1/jobs'));assert.ok(!f.rows.some(row=>row.run_attempt===2));
});
test('reuse needs the referenced nonempty part and matching source digest',async()=>{
  const f=copiedFixture();assert.equal((await f.clean(onlyThree)).deleted_runs,1);
  const path=[...f.files.keys()].find(p=>p.endsWith('0002.jsonl'));
  const row=JSON.parse(f.files.get(path).toString());row.empty_evidence.inherited_jobs[0].sha256='0'.repeat(64);
  f.files.set(path,Buffer.from(JSON.stringify(row)+'\n'));f.jobs[1].shift();
  assert.equal((await f.clean(onlyThree)).deleted_runs,0);
  f.files.set(path,Buffer.from(JSON.stringify(f.rows[1])+'\n'));
  f.files.delete([...f.files.keys()].find(p=>p.endsWith('0001.zip')));
  assert.equal((await f.clean(onlyThree)).deleted_runs,0);
});

for(const method of ['id','fingerprint'])test(`missing exact job log retains even with matching ${method}`,async()=>{
  const body=buildZip(Array.from({length:5},(_,i)=>({name:`${i}_private-matrix-${i===4?'40':i}.txt`,data:Buffer.from('log'),unixMode:0o100644})));
  const f=copiedFixture(j=>{if(method==='id')j[2][4].id=j[1][4].id;},{body});
  const r=await f.clean(onlyThree);
  assert.equal(r.deleted_runs,0);assert.equal(r.failure_reasons[3],'log_download:empty_unconfirmed');
  assert.deepEqual(f.rows.map(row=>row.run_attempt),[1]);
});
test('corrupt local filename in an otherwise complete ZIP is not source proof',async()=>{
  const body=Buffer.from(matrixZip);body[30]^=1;
  const f=copiedFixture(undefined,{body});const r=await f.clean(onlyThree);
  assert.equal(r.deleted_runs,0);assert.equal(r.failure_reasons[3],'log_download:empty_unconfirmed');
});
test('legacy inheritance requires fresh proof from the archived nested ZIP index',async()=>{
  const f=copiedFixture();assert.equal((await f.clean(onlyThree)).deleted_runs,1);
  const path=[...f.files.keys()].find(p=>p.endsWith('0002.jsonl'));
  const row=JSON.parse(f.files.get(path).toString());delete row.empty_evidence.source_entries_verified;
  f.files.set(path,Buffer.from(JSON.stringify(row)+'\n'));f.requests.length=0;
  assert.equal((await f.clean(onlyThree)).deleted_runs,1);
  assert.deepEqual(f.requests.slice(0,3),['2/logs','2/jobs','1/jobs']);
  assert.equal(f.rows.at(-1).empty_evidence.source_entries_verified,true);
});
test('a previous nonempty part containing only unrelated jobs still retains on retry',async()=>{
  const f=copiedFixture(undefined,{body:zip});
  assert.equal((await f.clean(onlyThree)).deleted_runs,0);f.requests.length=0;
  const r=await f.clean(onlyThree);assert.equal(r.deleted_runs,0);
  assert.equal(r.failure_reasons[3],'log_download:empty_unconfirmed');assert.ok(!f.requests.includes('1/logs'));
});
