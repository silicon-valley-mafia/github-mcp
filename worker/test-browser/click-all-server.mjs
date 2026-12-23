// In-memory admin server for the "click every button" check (admin-click-all.mjs).
// Same idea as admin-page.mjs: the Worker runs in this Node process with an in-memory KV, GitHub and the runner are
// stubbed, and nothing but http://localhost is ever reached (any other fetch is answered by the stub below and
// recorded in `outbound`). No real secret is used: every secret-looking value here is a made-up CANARY that the
// check later searches for on the page, in API answers and in the console.
import http from "node:http";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { coordinate } from '../src/storage-roles.js';

export function storageLock() {
  const source='me/site',next='me/next';
  const state={moves:[],revision:7,since:Date.now()-180000,until:0,problem:'Could not read or restore Actions variables',
    plan:{source,next,before:{pc_inbox:{repo:source,old:['me/other']}},after:{pc_inbox:{repo:next,old:[source,'me/other']}},
      vars:{PC_INBOX_REPO:source,PC_INBOX_REPO_OLD:'me/other'},
      changes:{PC_INBOX_REPO:next,PC_INBOX_REPO_OLD:source+',me/other'}}};
  const storage={transaction:fn=>fn({get:()=>state,put:()=>{}})};
  const ops=[];
  return {state,ops,idFromName:name=>name,get:()=>({async fetch(url,init){
    if(url!=='https://lock/storage')return Response.json({});
    const body=JSON.parse(init.body);
    ops.push(body.op);
    return Response.json(await coordinate(storage,body));
  }})};
}

// Per-page state. All More writes stop here; no dispatch or user session changes.
export function moreFixture() {
  const queue={name:'QUEUE_SHARE_MAX',value:'50',default:50,lo:1,hi:100,scope:'worker',off_ok:false,unit:'%',help:'Maximum queue share'};
  let guard={spec:'example/site:src',lock:false};
  const backups={saves:[{name:'prior',connections:1,at:'2026-01-01'}],versions:[{sha:'a'.repeat(40),at:'2026-01-02',message:'fixture'}],
    max_saves:50,parts:['profiles','settings','tokens','connect'],catalog_at:'2026-01-03',
    preview:{from:'latest',at:'2026-01-02',parts:['settings'],diff:{settings:{changes:['QUEUE_SHARE_MAX: 50 → 40']}}}};
  return (key,b)=>{
    if(key==='runner-settings') {
      if(!b)return {settings:[queue]};
      queue.value=b.values.QUEUE_SHARE_MAX;
      return {ok:true,values:b.values,variables:{QUEUE_SHARE_MAX:'updated'},applied_now:['QUEUE_SHARE_MAX']};
    }
    if(key==='backups') return {...backups,ok:true};
    if(key==='mode')return {ok:true,mode:b.mode};
    if(key==='timer')return {ok:true,expires_at:null};
    if(key==='tokens') return keysFixture();
    if(key==='session')return {minutes:b?.minutes||60,exp:Date.now()+3600000,now:Date.now()};
    if(key==='listed')return {ok:true,value:b.value,names:[]};
    if(key==='repos')return b?{ok:true,variables:{LOG_KEEP_REPO:'updated'}}:{choices:['example/logs'],audit_secret:[],
      pending_plan:{roles:['audit'],source:'example/audit',next:'example/next',revision:3,active:false,canClear:true},
      storage:[{role:'audit',current:'example/audit',ready:true,old:[]}],settings:[
      {name:'LOG_KEEP_REPO',value:'',label:'Runner logs',help:'Private target',off:true}]};
    if(key==='status')return {status:{runner:'off'},alerts:[],code_guard:guard,quotaSettings:{override:'off',saverPercent:90,alertPercents:[50,80]}};
    if(key==='codeguard'){
      guard={spec:b.action==='set'?b.spec||'example/site:src':guard.spec,lock:b.action==='set'?guard.lock:b.action==='lock'};
      return {ok:true,code_guard:guard};
    }
    if(key==='quota-settings'||key==='stop-scope')return {ok:true};
    if(key==='home')return {scope:{commands:false,code:false}};
    if(key==='tests')return b?{ok:true,suite:b.suite}:{suites:[{id:'fixture',name:'Fixture',file:'fixture.yml',last:{status:'completed',conclusion:'success'}}]};
    if(key==='usage')return {enabled:true,days:[],missing:[],totals:{calls:0},by_tool:[],conn_ids:['admin']};
    if(key==='events')return {cfg:{on:true,repo:'example/events',branch:'main',identity:'main',rev:2},outbox:{count:1},weeks:[{key:'2026-W50',path:'events/2026/W50.jsonl'}],weeks_more:'2026'};
    if(key==='state')return {listed:{value:'',defaults:['read_file'],names:['read_file']},default_tier:'read-only',profiles_enforced:true,
      rows:[],tiers:['read-only'],log:[],mode:'both',mode_source:'page',master_password_set:true};
    throw new Error('Unstubbed More action');
  };
}
export function commandsFixture(body) {
  if (!body) return {cfg:{on:false,app:'fixture'},count:3,risks:{1:1,2:2},apps:['fixture'],
    permissions:[{kind:'R',key:'issues',title:'Issues'}],
    connections:[{id:'0000000000000001',label:'Example',tier:'read-only',full_app:'2 -delete-*'}]};
  if (body.action === 'count') return {allowed:2,total:3,by_risk:{1:1,2:1},text:body.full_app};
  if (body.action === 'find') return {total:2,shown:2,commands:[
    {command:'list-issues',path:'/repos/{owner}/{repo}/issues',risk:1,method:'GET',permissions:['issues:read']},
    {command:'fixture-write',path:'/fixture/{owner}',risk:4,method:'POST',permissions:['issues:write']}
  ]};
  if (body.action === 'schema') {
    const write = body.command === 'fixture-write';
    return {command:body.command,method:write?'POST':'GET',risk:write?4:1,risk_text:'fixture',
      path:'/fixture/{owner}',path_params:['owner'],permissions:['issues:read'],works_with_installation_token:true,
      fields:{query:[{name:'page',type:'integer'}],body:[{name:'active',type:'boolean'}]},
      docs:'https://docs.github.com/en/rest'};
  }
  if (body.action === 'accounts') return {text:JSON.stringify({app:'fixture',accounts:[
    {account:'example',missing_permissions:1,missing:['issues']}]})};
  if (body.action === 'set') {
    // Classic faSet reads the saved configuration before refreshing the catalog.
    const current = commandsFixture().cfg;
    const on = body.on === undefined ? current.on : body.on === true;
    const app = body.app === undefined ? current.app : String(body.app || '');
    return {ok:true,cfg:{on,app,at:'2026-01-01T00:00:00.000Z'},
      note:on ? 'applies to the next call (the tool list follows within 60 s)'
        : 'refused for every connection from the next call (the tool list follows within 60 s)'};
  }
  if (['run','graphql'].includes(body.action)) return {text:JSON.stringify({status:200,token:'CANARY_COMMAND',result:'CANARY_OTHER'})};
  throw new Error('Unexpected command fixture action');
}

export function keysFixture() {
  return { ok:true, prefer_default:'mine', groups:{}, groups_text:'', internal_token:'',
    tokens:[{name:'sample', account:'fixture', use:'read', scope:['demo'], prefer:'default', hint:'CANARY_HIDDEN'},
      {name:'extra',kind:'app',app_id:'77',account:'demo[bot]',app_owner:'org',use:'off',scope:[],prefer:'default',
        approved:[{id:'12',account:'past'}],user_signin:true,users:[{login:'example',refreshable:true}]}],
    runner:{tokens:[{name:'extra',source:'admin',installations:[{id:'11',account:'team',repository_selection:'selected',repos:2}]}]},
    repo_rules:[{repo:'demo/*',token:'sample',only:true}], repo_rules_text:'demo/* = sample only' };
}

export const CANARY = {
  mcp_key_1: "client-key-CANARY-aaaaaaaaaaaaaaaa",
  mcp_key_2: "client-key-CANARY-bbbbbbbbbbbbbbbb",
  mcp_key_3: "client-key-CANARY-cccccccccccccccc",
  runner_key: "runner-key-CANARY-xxxxxxxxxxxxxxxx",
  passcode: "one-time-passcode-CANARY-123456",
  master_password: "master-password-CANARY-long-enough",
  main_pat: "ghp_CANARYmainpat0000000000000000000000",
  extra_token: "ghp_CANARYextra" + "f".repeat(25), // typed into the "extra token" box by the seed step
  typed_secret: "ghp_CANARYtyped" + "e".repeat(25), // typed into every other password box by the crawler
};
const SALT = "00112233445566778899aabbccddeeff";

export async function startAdmin({ workerModule = process.env.WORKER_MODULE, listen = true } = {}) {
  // WORKER_MODULE=<bundle.mjs>: the Worker as deployed (esbuild bundle with keepNames); default: the source.
  const W = await import(workerModule ? pathToFileURL(workerModule).href : "../src/index.js");
  const { sha256hex } = await import("../src/admin.js");
  const { keyId } = await import("../src/profiles.js");
  const worker = W.default;
  const KEYS = [CANARY.mcp_key_1, CANARY.mcp_key_2, CANARY.mcp_key_3];

  const m = new Map();
  const kv = { async get(k, t) { const v = m.get(k); return v === undefined ? null : t === "json" ? JSON.parse(v) : v; },
    async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); } };
  W._resetMemory(); W._resetSettings();
  const env = { MCP_KEY: KEYS.join(","), CF_ANALYTICS_TOKEN: 'stub', CF_ANALYTICS_ACCOUNT: 'fixture', CF_QUOTA_SAVER: 'on', RUNNER_KEY: CANARY.runner_key, GH_REPO: "o/github-mcp", MCP_GH_PAT: CANARY.main_pat,
    ADMIN_MASTER_PASSWORD: CANARY.master_password, AUDIT: "off", PROFILE_SNAPSHOTS: "off", STATE: kv };
  const ctx = { waitUntil(p) { Promise.resolve(p).catch(() => {}); } };

  // Per-server comparison copy, with real row digests and no live binding.
  const { policyDigests } = await import('../src/policy-digest.js');
  let copy = null, revision = 0, last_seed_at = null;
  let mode='kv', pending=false, fenced=false, markers=0, generation=0;
  const status = () => ({mode,outstanding_markers:markers,oldest_marker_age_ms:markers?42000:null,marker_generation:generation,publish_pending:pending,fenced,revision,last_seed_at,digest:copy === null ? null : createHash('sha256').update(copy).digest('hex')});
  const archived=[];
  const book = {status,writerRead:()=>({...status(),text:copy,epoch:0}),
    beginClassic:()=>1,endClassic:()=>true,observe:()=>{},
    setMode(next,digest,from){
      if(from!==mode||pending||digest!==status().digest||copy!==m.get('profiles'))return {ok:false};
      mode=next;return {ok:true,mode};
    },
    clearMarkers(digest,g){
      if (mode!=='kv'||g!==generation||!markers||digest!==status().digest||copy!==m.get('profiles'))return {ok:false};
      const cleared=markers;markers=0;generation++;return {ok:true,cleared};
    },
    reviews(offset){return archived.slice(offset,offset+26).map(r=>r.key);},
    reviewBytes(key,side){
      const item=archived.find(r=>r.key.revision===key.revision && r.key.live_digest===key.live_digest && r.key.pending_digest===key.pending_digest);
      return item?new TextEncoder().encode(item[side]).buffer:null;
    },
    reconcile(expected,prior,version){
      if(!pending||!fenced||version!==revision||prior!==status().digest||expected!==createHash('sha256').update(m.get('profiles')).digest('hex'))return {ok:false};
      archived.unshift({key:{revision,live_digest:expected,pending_digest:prior},live:m.get('profiles'),pending:copy});
      m.set('profiles',copy);pending=fenced=false;return {ok:true,revision,publish_pending:false};
    },
    retry(){pending=false;return status();},
    async reseed(){return {ok:true,...await this.seed(m.get('profiles'))};},
    async seed(text) {
    const changed = text !== copy;
    if (changed) {copy=text; revision++; last_seed_at=new Date().toISOString();}
    return {...status(),changed};
  },async digests(ids) {
    const {connections}=await policyDigests(copy ?? '{"connections":{}}',ids);
    return {...status(),connections};
  }};
  env.POLICY_COPY='on';
  env.POLICY_BOOK={idFromName:name=>name,get:()=>book};
  // Isolated owner UI fixture. No archive alarm or GitHub request.
  const inboxDefaults={days:7,targets:[{repo:'fixture/private',branch:'main',auth:'pat',secret:'PC_INBOX_PAT_TEST'}]};
  let inboxSettings=null,sealed=true;
  const inboxCalls=[];
  const inbox={
    ownerStatus:()=>({ok:true,active:true,rows:42,bytes:5000,groups:3,gap_count:1,gaps:{inbox_full:{count:1}},
      settings:inboxSettings||inboxDefaults,override:!!inboxSettings,conflict:!!inboxSettings,
      sealed:sealed?{generation:'a'.repeat(36),created:Date.now()-60000,count:12,repos:['fixture/private']}:null,
      last:null,next:null,failures:1,error:sealed?'divergent':null,results:[{repo:'fixture/private',result:'divergent'}]}),
    ownerChange(action,body){
      inboxCalls.push(action);
      if(action==='abandon')sealed=false;
      if(action==='save')inboxSettings=body;
      if(action==='reset')inboxSettings=null;
      return {ok:true};
    }
  };
  const enableInbox=()=>Object.assign(env,{PC_PROVIDER:'on',PC_AUDIT_INBOX:'on',PC_INBOX_ARCHIVE:'on',AUDIT:'on',
    PC_INBOX:{idFromName:s=>s,get:()=>inbox}});
  const disableInbox=()=>{delete env.PC_PROVIDER;delete env.PC_AUDIT_INBOX;delete env.PC_INBOX_ARCHIVE;delete env.PC_INBOX;env.AUDIT='off';};

  // ---- GitHub + runner stubs (only our own server is reached for real) ----
  const realFetch = globalThis.fetch;
  const vars = new Map();
  const rotations=[];
  const {roles}=await import('../src/storage-roles.js');
  function storageFixture(on,{confirm=true,pending=false}={}) {
    W._resetMemory();
    delete env.WAKE_LOCK;
    if(!on) {
      m.delete('runner');delete env.RUNNER_VPC;
      for(const k of [...Object.values(roles),'PC_INBOX_REPO_OLD'])vars.delete(k);
      return;
    }
    const active={};
    for(const [role,key] of Object.entries(roles)) {
      const repo=role==='pc_inbox'?'me/site':'me/'+role;
      vars.set(key,repo);
      active[role]={repo,old:[]};
    }
    vars.set('PC_INBOX_REPO_OLD','me/other');
    if(pending) {
      env.WAKE_LOCK=storageLock();
      if(pending==='active')env.WAKE_LOCK.state.until=Date.now()+120000;
    }
    m.set('runner',JSON.stringify({transport:'vpc',run_id:'123',at:Date.now()}));
    env.RUNNER_VPC={async fetch(url,init){
      if(url.endsWith('/log-writes'))return J(200,{batches:12,files_per_batch:2,api_calls_saved:48,last_flush:'2026-01-01T00:00:00Z',journal_pending:init.method==='POST'?0:3});
      if(url.endsWith('/status'))return J(200,{storage:{roles:active,
        repos:[{repo:'me/site',size_mb:801,level:'warn'}],rollover:{pending:env.WAKE_LOCK?.state.plan?.source,lastByRole:{pc_inbox:{at:1700000000000}}}}});
      if(url.endsWith('/storage/rotate')) {
        const role=init.headers['x-storage-role'],repo=init.headers['x-storage-repo'];
        rotations.push({role,repo});
        const ok=confirm && init.method==='POST' && active[role]?.repo===repo && !!repo;
        return new Response(null,{status:ok?204:409});
      }
      return new Response(null,{status:404});
    }};
  }
  const outbound = []; // every stubbed call the Worker made: "METHOD url -> status"
  const evSha = (text) => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest("hex");
  const evFiles = new Map([["events/2026/W01.jsonl", Array.from({ length: 120 }, (_, i) => JSON.stringify({ at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), text: "old event " + i, seq: i + 1 })).join("\n") + "\n"]]);
  const J = (code, obj, headers = {}) => new Response(JSON.stringify(obj), { status: code, headers: { "content-type": "application/json", ...headers } });
  const stub = async (u, init) => {
    // Feed the real quotaStatus reader, never Cloudflare or a live log repository.
    if ((init?.method || 'GET') === 'GET') {
      if (u === 'https://api.github.com/repos/o/github-mcp/actions/variables/LOG_KEEP_REPO') return J(200,{value:'o/quota-fixture'});
      if (u === 'https://api.github.com/repos/o/quota-fixture') return J(200,{private:true,visibility:'private',full_name:'o/quota-fixture'});
      if (u.startsWith('https://api.github.com/repos/o/quota-fixture/contents/usage/cloudflare/')) {
        const now = Date.now();
        const days = Array.from({length:8}, (_,i) => {
          const at = now - i * 86400000;
          const used = {workers:85000-i*5000,reads:40000,writes:200,deletes:0,lists:1,objects:123,rowsRead:456};
          return {date:new Date(at).toISOString().slice(0,10),at,used,unsupported:['rowsWritten'],scripts:[{name:'fixture-worker',used}]};
        });
        const json = JSON.stringify({days});
        return J(200,{type:'file',sha:'a'.repeat(40),size:json.length,content:btoa(json)});
      }
    }
    const method = (init && init.method) || "GET";
    const hdr = (n) => { const h = init && init.headers; if (!h) return ""; return String((typeof h.get === "function" ? h.get(n) : h[n] || h[n.toLowerCase()] || h[n[0].toUpperCase() + n.slice(1)]) || ""); };
    if (u.includes("/actions/workflows/") && u.includes("/runs")) return J(200, { workflow_runs: [] });
    if (u.startsWith("https://api.github.com/user/repos")) return J(200, [{ full_name: "me/site" }, { full_name: "me/other" }]);
    if (u === "https://api.github.com/user") return J(200, { login: hdr("authorization").endsWith(" " + CANARY.main_pat) ? "owner" : "friend" },
      { "github-authentication-token-expiration": "2027-01-31 00:00:00 UTC" });
    const vm = u.match(/\/actions\/variables(?:\/([A-Z_0-9]+))?/);
    if (vm) {
      const body = init && init.body ? JSON.parse(init.body) : {};
      if (!vm[1] && method === "GET") return J(200, { variables: [...vars].map(([name, value]) => ({ name, value })) });
      if (!vm[1] && method === "POST") { vars.set(body.name, body.value); return new Response(null, { status: 201 }); }
      if (method === "GET") return vars.has(vm[1]) ? J(200, { name: vm[1], value: vars.get(vm[1]) }) : J(404, { message: "Not Found" });
      if (method === "PATCH") { if (!vars.has(vm[1])) return new Response(null, { status: 404 }); vars.set(vm[1], body.value); return new Response(null, { status: 204 }); }
      if (method === "DELETE") return new Response(null, { status: vars.delete(vm[1]) ? 204 : 404 });
    }
    const em = u.match(/^https:\/\/api\.github\.com\/repos\/me\/(?:site|other)(?:\/(contents|branches)\/([^?]*))?/);
    if (em) {
      if (em[1] !== "contents") return J(200, em[1] === "branches" ? { name: "main" } : { full_name: "me/site", private:true, default_branch: "main", permissions: { push: true, admin: true } });
      const path = decodeURIComponent(em[2]);
      if (method === "PUT") { const b = JSON.parse(init.body); evFiles.set(path, Buffer.from(b.content, "base64").toString("utf8")); return J(201, { content: { path } }); }
      if (evFiles.has(path)) return /raw/.test(hdr("accept")) ? new Response(evFiles.get(path), { status: 200 }) : J(200, { type: "file", path, sha: evSha(evFiles.get(path)) });
      const kids = new Map();
      for (const [fp, text] of evFiles) if (fp.startsWith(path + "/")) { const rest = fp.slice(path.length + 1), name = rest.split("/")[0];
        kids.set(name, rest.includes("/") ? { type: "dir", name, path: path + "/" + name } : { type: "file", name, path: fp, sha: evSha(text), size: text.length }); }
      return kids.size ? J(200, [...kids.values()]) : J(404, { message: "Not Found" });
    }
    return new Response(null, { status: 204 });
  };
  globalThis.fetch = async (url, init) => {
    const u = String(url instanceof Request ? url.url : url);
    // Only this server's own exact origin is reached for real (parsed origin, not a string prefix), and a redirect is
    // not followed (it could point anywhere). Everything else is answered by the stub and recorded.
    let own = false; try { own = new URL(u).origin === base; } catch { own = false; }
    if (own) return realFetch(url, { ...(init || {}), redirect: "manual" });
    const r = await stub(u, init || (url instanceof Request ? { method: url.method, headers: url.headers } : undefined));
    outbound.push(`${(init && init.method) || "GET"} ${u.slice(0, 160)} -> ${r.status}`);
    return r;
  };

  // ---- the server ----
  let base = "http://localhost:1";
  const planted = { on: false }; // self-test: one route that always answers 500 (see admin-click-all.mjs CLICK_ALL_SELFTEST)
  const handle = async (req) => {
    const u = new URL(req.url);
    if (planted.on && u.pathname === "/admin/api/__planted_500") return new Response("planted server error", { status: 500 });
    if (planted.on && u.pathname === "/admin/api/__planted_404") return J(404, { error: "planted quiet 404" });
    return worker.fetch(req, env, ctx);
  };
  const DROP = new Set(["connection", "keep-alive", "transfer-encoding", "content-length", "upgrade"]);
  const crashes = []; // exceptions thrown by worker.fetch (answered as 500)
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !DROP.has(k)));
      const r = await handle(new Request(base + req.url, { method: req.method, headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.concat(chunks) }));
      const h = {}; for (const [k, v] of r.headers) if (k !== "set-cookie") h[k] = v;
      const sc = typeof r.headers.getSetCookie === "function" ? r.headers.getSetCookie() : []; if (sc.length) h["set-cookie"] = sc;
      res.writeHead(r.status, h);
      res.end(Buffer.from(await r.arrayBuffer()));
    } catch (e) { crashes.push(`${req.method} ${req.url}: ${String((e && e.stack) || e).slice(0, 600)}`); res.writeHead(500); res.end(String((e && e.stack) || e)); }
  });
  if (listen) { await new Promise((ok) => server.listen(0, "localhost", ok)); base = `http://localhost:${server.address().port}`; }

  // Admin ON (what the workflow "admin: turn admin page ON" does).
  const on = await handle(new Request(base + "/admin/control", { method: "POST", headers: { "content-type": "application/json", "x-runner-key": CANARY.runner_key },
    body: JSON.stringify({ action: "enable", pass_hash: await sha256hex(SALT + CANARY.passcode), salt: SALT }) }));
  if (on.status !== 200) throw new Error("could not switch the admin page on: HTTP " + on.status);
  const ids = await Promise.all(KEYS.map((k) => keyId(k)));

  return { base, handle, env, m, vars, evFiles, outbound, crashes, ids, planted, passcode: CANARY.passcode, password: CANARY.master_password,
    enableInbox,disableInbox,inboxCalls,
    storageFixture,rotations,
    abandonMarker:()=>{markers++;generation++;},
    blockPolicy:()=>{pending=fenced=true;m.set('profiles',copy+' ');},
    pendingPolicy:()=>{pending=true;},policyMode:()=>mode,
    stored: () => JSON.parse(m.get("profiles") || "{}"),
    close: () => { globalThis.fetch = realFetch; if (listen) server.close(); } };
}
