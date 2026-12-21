// No live Worker, provider, credentials or grants. Both HTTP origins are loopback.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {randomBytes, createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {once} from 'node:events';
const {chromium}=createRequire((process.env.PW_DIR || process.cwd())+'/')('playwright');
const {default:worker}=await import(process.env.WORKER_MODULE ? pathToFileURL(process.env.WORKER_MODULE).href : '../src/index.js');
const random=()=>randomBytes(32).toString('base64url');
const data=new Map();
const env={OAUTH:'on',PROFILES:'on',AUDIT:'off',GH_REPO:'fixture/server',RUNNER_KEY:random(),MCP_KEY:random(),
  ADMIN_MASTER_PASSWORD:random(),STATE:{
    async get(k,type){return !data.has(k)?null:type==='json'?JSON.parse(data.get(k)):data.get(k);},
    async put(k,v){data.set(k,v);}, async delete(k){data.delete(k);},
    async list({prefix=''}){return {keys:[...data.keys()].filter(k=>k.startsWith(prefix)).map(name=>({name})),list_complete:true};}
  }};
const listen=async server=>{
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  return `http://127.0.0.1:${server.address().port}`;
};
const client=createServer((req,res)=>{
  res.writeHead(req.url.startsWith('/return?')?200:404,{'content-type':'text/plain','cache-control':'no-store'});
  res.end('Fixture callback');
});
const doc='https://client.example/metadata.json';
const pending=[], approvals=[], errors=[];
let observeApproval;
const server=createServer(async (req,res)=>{
  try {
    const chunks=[]; for await(const part of req) chunks.push(part);
    const request=new Request(origin+req.url,{method:req.method,headers:req.headers,
      ...(chunks.length?{body:Buffer.concat(chunks)}:{})});
    if (process.env.OAUTH_NEGATIVE_CONTROL==='1' && req.url==='/oauth/authorize' && req.method==='POST') {
      assert.equal(request.headers.get('sec-fetch-mode'),'navigate');
      request.headers.delete('sec-fetch-mode');
    }
    const response=await worker.fetch(request,env,{waitUntil:p=>pending.push(p)});
    const bytes=Buffer.from(await response.arrayBuffer());
    if(req.url==='/oauth/authorize' && req.method==='POST') {
      approvals.push({mode:request.headers.get('sec-fetch-mode'),status:response.status,location:response.headers.has('location'),
        script:bytes.includes('location.replace(')});
      observeApproval?.();
    }
    res.writeHead(response.status,Object.fromEntries(response.headers)); res.end(bytes);
  } catch {errors.push('fixture request failed');res.writeHead(500);res.end();}
});
const realFetch=globalThis.fetch;
let browser,origin,callbackOrigin,metadataReads=0;
try {
  origin=await listen(server); callbackOrigin=await listen(client);
  const redirect_uri=callbackOrigin+'/return?fixture=1';
  globalThis.fetch=async input=>{
    if (String(input)!==doc) {errors.push('unexpected outbound fetch'); throw Error('offline fixture');}
    metadataReads++;
    return Response.json({client_id:doc,client_name:'Fixture URL',redirect_uris:[redirect_uri],token_endpoint_auth_method:'none'});
  };
  browser=await chromium.launch({headless:true});
  const context=await browser.newContext({serviceWorkers:'block'});
  await context.route('**/*',route=>[origin,callbackOrigin].includes(new URL(route.request().url()).origin)?route.continue():route.abort());
  const post=async(path,values,json=false)=>{
    const response=await realFetch(origin+path,{method:'POST',redirect:'manual',headers:{'content-type':json?'application/json':'application/x-www-form-urlencoded'},
      body:json?JSON.stringify(values):new URLSearchParams(values)});
    assert.equal(response.status,json?201:200,path); return response.json();
  };
  const registered=await post('/oauth/register',{client_name:'Fixture DCR',redirect_uris:[redirect_uri],token_endpoint_auth_method:'none'},true);
  assert.ok(registered.client_id.startsWith('gmc.'));
  for(const client_id of [doc,registered.client_id]) {
    const page=await context.newPage();
    page.on('pageerror',()=>errors.push('script failure'));
    const verifier=random(), state=random(), resource=origin+'/mcp';
    const query=new URLSearchParams({response_type:'code',client_id,redirect_uri,resource,state,scope:'mcp',
      code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url')});
    const pageResponse=await page.goto(origin+'/oauth/authorize?'+query);
    assert.equal(pageResponse.status(),200);
    assert.match(pageResponse.headers()['content-security-policy'],/form-action 'self'/);
    assert.ok((await page.locator('body').innerText()).includes(redirect_uri));
    await page.locator('input[name=password]').fill(env.ADMIN_MASTER_PASSWORD);
    // No manual callback navigation: Chromium must execute the real nonce script under CSP.
    // Inspect the POST itself before awaiting the callback: CSP can block an
    // external 302 after a form submission. A timeout is not a valid control.
    // Observe at the fixture boundary even if Chromium suppresses a CSP-blocked 302.
    const posted=new Promise(resolve=>{observeApproval=resolve;});
    await page.getByRole('button',{name:'Approve',exact:true}).click({noWaitAfter:true});
    let timer;
    try { await Promise.race([posted,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('missing approval POST')),15000);})]); }
    finally {clearTimeout(timer);observeApproval=null;}
    const actual=approvals.at(-1);
    if (process.env.OAUTH_NEGATIVE_CONTROL==='1') {
      assert.deepEqual(actual,{mode:null,status:302,location:true,script:false});
    }
    assert.equal(actual.mode,'navigate','OAUTH_NAVIGATION_ASSERTION: expected navigate');
    assert.deepEqual(actual,{mode:'navigate',status:200,location:false,script:true});
    await page.waitForURL(u=>u.origin===callbackOrigin && u.pathname==='/return',{timeout:15000});
    const dest=new URL(page.url());
    assert.equal(dest.searchParams.get('fixture'),'1'); assert.equal(dest.searchParams.get('state'),state);
    assert.equal(dest.searchParams.get('iss'),origin);
    const code=dest.searchParams.get('code'); assert.ok(code?.startsWith('gmk.'));
    const first=await post('/oauth/token',{grant_type:'authorization_code',client_id,redirect_uri,code,code_verifier:verifier,resource});
    assert.ok(first.access_token && first.refresh_token);
    const renewed=await post('/oauth/token',{grant_type:'refresh_token',client_id,refresh_token:first.refresh_token,resource});
    assert.ok(renewed.access_token && renewed.refresh_token && renewed.refresh_token!==first.refresh_token);
    await page.close();
  }
  await Promise.all(pending);
  assert.equal(approvals.length,2); assert.equal(metadataReads,1); assert.deepEqual(errors,[]);
  console.log('OAuth Chromium: URL and registered clients completed browser approval, code exchange and refresh');
} finally {
  globalThis.fetch=realFetch;
  await browser?.close();
  for(const s of [server,client]) {s.close();s.closeAllConnections();}
}
