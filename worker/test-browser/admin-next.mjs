import { seedQuota } from './home-fixture.mjs';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { startAdmin, CANARY, keysFixture, commandsFixture, moreFixture } from './click-all-server.mjs';
import { routes } from '../admin-ui/src/core/router.js';

const sizes = [[320,640],[390,844],[768,1024],[1024,1366],[1366,768],[1920,1080],[2560,1440]];
const controls = 'button,a[href],input,select,textarea,[tabindex="0"]';
const out = process.env.OUT_DIR || 'admin-next-report';
const report = [];
const morePattern=/\/admin\/api\/(runner-settings|repos|state|listed|mode|timer|backups|session|status|home|tokens|quota-settings|stop-scope|codeguard|tests|usage|events)(?:\?.*)?$/;
async function stubMore(page,record) {
  const answer=moreFixture();
  await page.route(morePattern,r=>{
    const req=r.request(),key=new URL(req.url()).pathname.split('/').pop();
    const body=req.method()==='POST'?req.postDataJSON():null;
    if(body)record.set(key+':'+(body.action||'')+(key==='timer'&&body.minutes===null?'remove':''),req.postDataBuffer());
    if(key==='backups'&&body?.action==='save'&&body.name==='prior'&&!body.overwrite)
      return r.fulfill({status:409,json:{exists:true,error:'Existing name'}});
    const q=new URL(req.url()).searchParams;
    if(key==='events'&&q.has('path'))return r.fulfill({json:{rev:2,path:q.get('path'),total:2,
      events:[{at:'2026-01-01',text:q.has('before')?'Older fixture':'Recent fixture'}],
      more:!q.has('before'),next:q.has('before')?null:'o1'}});
    if(key==='events'&&q.has('years_before'))return r.fulfill({json:{...answer(key,body),weeks:[],weeks_more:null}});
    if(key==='events'&&body)return r.fulfill({json:body.action==='flush'?{wrote:[]}:{cfg:answer(key).cfg}});
    return r.fulfill({json:answer(key,body)});
  });
}
async function classicMore(context,base) {
  const old=await context.newPage(), bodies=new Map();
  old.setDefaultTimeout(8000);
  old.on('dialog',d=>d.accept(d.type()==='prompt'?'CLEAR example/audit':undefined));
  try {
    await stubMore(old,bodies);
    async function send(selector,path) {
      const received=old.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/admin/api/'+path));
      await old.locator(selector).click();
      await received;
    }
    await old.goto(base+'/admin/server');
    await old.locator('#lw-LOG_FLUSH_SECONDS').fill('61');
    await send('#lwSave','log-writes');
    await old.click('#lwRefresh');
    await send('#lwFlush','log-writes');
    await old.locator('#logWrites [role=status]').filter({hasText:/Flush complete|No reporting runner/}).waitFor();
    await old.locator('[data-rs=QUEUE_SHARE_MAX]').fill('63');
    await send('#rssave','runner-settings');
    await send('#lnone','listed');
    await old.locator('[data-rp=LOG_KEEP_REPO]').fill('example/logs');
    await send('[data-rpsave=LOG_KEEP_REPO]','repos');
    await send('[data-rotate=audit]','repos');
    await send('#rpstorage button:text-is("Resolve pending change")','repos');
    await send('#rpstorage button:text-is("Clear plan (keep current pointers)")','repos');
    await send('#cfSave','quota-settings');
    await old.goto(base+'/admin');
    await old.waitForFunction(()=>document.querySelector('#cgspec').value==='example/site:src');
    await old.locator('#cgspec').evaluate(el=>{el.closest('details').open=true;});
    await old.locator('#cgspec').fill('example/site:src');
    await send('#cgsave','codeguard');
    await old.waitForFunction(()=>document.getElementById('cgmsg').textContent.includes('saved'));
    await send('#clock','codeguard');
    await old.waitForFunction(()=>document.getElementById('smsg').textContent.includes('locked'));
    await old.waitForFunction(()=>document.getElementById('clock').textContent.startsWith('Unlock'));
    await send('#clock','codeguard');
    await old.waitForFunction(()=>document.getElementById('smsg').textContent.includes('unlocked'));
    await old.locator('#evsave:enabled').waitFor();
    await old.locator('#evon').uncheck();
    await old.locator('#evrepo').fill('example/other');
    await old.locator('#evbranch').fill('main');
    await send('#evsave','events');
    await old.goto(base+'/admin/maintenance');
    await old.locator('#info').filter({hasText:'Login mode'}).waitFor({state:'attached'});
    await old.locator('#mode').selectOption('either');
    await send('#mset','mode');
    await old.locator('#mins').fill('45');
    await send('#tset','timer');
    await send('#tclr','timer');
    await old.locator('#bname').fill('sample');
    await send('#bsave','backups');
    await send('#bref','backups');
    await send('[data-b=latest] [data-ba=preview]','backups');
    await send('[data-b=latest] [data-ba=restore]','backups');
    await send('[data-b="save:prior"] [data-ba=delete]','backups');
    await old.goto(base+'/admin/apps');
    await old.locator('#duapp').selectOption('extra');
    await old.locator('#dusec').fill('a'.repeat(40));
    await send('#dusecsave','tokens');
    await send('#duon','tokens');
    await send('[data-dux]','tokens');
    return bodies;
  } finally {await old.close();}
}
async function stubCatalog(page, bodies, classic=false) {
  await page.route('**/admin/api/fullapp', route => {
    const req = route.request();
    const body = req.method() === 'POST' ? req.postDataJSON() : null;
    if (body) {
      const key = body.action+(body.dry_run === false ? '-confirmed' : '');
      bodies.set(key,req.postDataBuffer());
    }
    const reply = commandsFixture(body);
    // Classic displays raw result text. Exercise its serializers with benign replies only.
    if (classic && ['run','graphql'].includes(body?.action)) reply.text = '{"status":200}';
    return route.fulfill({json:reply});
  });
}
async function classicCatalog(context, base) {
  const classic = await context.newPage();
  const bodies = new Map();
  try {
    classic.setDefaultTimeout(8000);
    await stubCatalog(classic,bodies,true);
    await classic.goto(base + '/admin/commands');
    assert.equal(await classic.locator('#farisk').inputValue(),'5');
    await classic.locator('[data-fcnt]').filter({hasText:'2 of 3 commands allowed'}).first().waitFor();
    await classic.locator('#fawords').fill('/issues');
    await classic.locator('#faperm').selectOption('issues');
    await classic.locator('#fakind').selectOption('R');
    await classic.locator('#farisk').selectOption('2');
    await classic.locator('#fafind').click();
    await classic.locator('#farows').getByText('list-issues',{exact:true}).waitFor();
    await classic.locator('[data-fu="list-issues"]').click();
    await classic.locator('[data-pp="owner"]').fill('example');
    await classic.locator('[data-fqf="page"]').evaluate(node => node.closest('details').open = true);
    await classic.locator('[data-fqf="page"]').fill('2');
    await classic.locator('[data-fbf="active"]').selectOption('true');
    await classic.locator('#faracc').fill('example');
    await classic.locator('#farq').fill('{"limit":3}');
    await classic.locator('#farb').fill('{"other":false}');
    await classic.locator('#fadry').click();
    await classic.locator('#farmsg').filter({hasText:'preview ready'}).waitFor();
    await classic.locator('#fagq').evaluate(node => node.closest('details').open = true);
    await classic.locator('#fagq').fill('query { viewer { login } }');
    await classic.locator('#fagv').fill('{}');
    await classic.locator('#faga').fill('example');
    await classic.locator('#fagdry').click();
    await classic.locator('#fagmsg').filter({hasText:'preview ready'}).waitFor();
    await classic.locator('#faacc').click();
    await classic.locator('#faaccmsg').filter({hasText:'approved installation'}).waitFor();
    await classic.locator('#fasave').click();
    await classic.locator('#famsg').filter({hasText:'App commands'}).waitFor();
    return bodies;
  } finally { await classic.close(); }
}
const connectFixture = {installations:[{id:'21',account:'publicorg',state:'pending',permissions:{contents:'read'}}],
  gone:[{id:'22',account:'former',state:'approved, not installed any more'}]};
const fixturePem = 'BEGIN PRIVATE KEY fixture';
async function classicRequests(page, base) {
  const classic = await page.context().newPage();
  classic.setDefaultTimeout(8000);
  const expected = new Map();
  try {
    classic.on('dialog', d => d.accept());
    await classic.route(/\/admin\/api\/(tokens|connect)$/, r => {
      const req = r.request();
      const connect = req.url().endsWith('/connect');
      if (req.method() === 'POST') {
        expected.set(req.postDataJSON().action, req.postDataBuffer());
        return r.fulfill({status:400,json:{error:'fixture only'}});
      }
      return r.fulfill({json:connect ? connectFixture : keysFixture()});
    });
    await classic.goto(base + '/admin/tokens');
    await classic.locator('#xrows tr[data-x=sample]').waitFor({state:'attached'});
    const capture = async (selector, values = {}) => {
      const sent = classic.waitForResponse(r => r.request().method() === 'POST' && /\/admin\/api\/(tokens|connect)$/.test(r.url()));
      await classic.evaluate(({selector,values}) => {
        for (const [id,value] of Object.entries(values)) document.getElementById(id).value = value;
        document.querySelector(selector).click();
      },{selector,values});
      await sent;
    };
    await capture('#xadd',{xname:'fresh',xtok:'CANARY_NEW_KEY'});
    await capture('#rsave',{rrules:'demo/* = reserve'});
    await classic.goto(base + '/admin/apps');
    await classic.locator('#irows [data-ib=approve_install]').waitFor({state:'attached'});
    await classic.locator('#crows [data-ca=approve]').waitFor({state:'attached'});
    await capture('#aadd',{aname:'second',aid:'123',akey:fixturePem});
    for (const selector of ['[data-ib=approve_install]','[data-ib=revoke_install]','[data-ca=approve]','[data-ca=revoke]','#dusecsave','#dustart']) await capture(selector);
    return expected;
  } finally { await classic.close(); }
}
await mkdir(out, {recursive:true});
async function scanCanaries(page) {
  const snapshot = await page.evaluate(() => [document.documentElement.outerHTML, location.href,
    JSON.stringify(localStorage), JSON.stringify(sessionStorage)].join('\n'));
  for (const value of Object.values(CANARY)) assert.ok(!snapshot.includes(value), 'canary exposed');
}
async function scan(page) {
  await scanCanaries(page);
  const problems = await page.evaluate(() => {
    const errors = [];
    if (document.documentElement.scrollWidth > innerWidth) errors.push('horizontal overflow');
    for (const target of document.querySelectorAll('button,input,select,textarea,nav a,dialog a,main section a,.ui-choice a')) {
      if (!target.getClientRects().length) continue;
      const {width,height} = target.getBoundingClientRect();
      if (width < 44 || height < 44) errors.push(`small target: ${target.tagName} ${width}x${height}`);
    }
    const lum = color => color.match(/\d+/g).slice(0,3).reduce((sum, n, i) => {
      const x = n / 255;
      return sum + [0.2126,0.7152,0.0722][i] * (x <= .04045 ? x/12.92 : ((x+.055)/1.055)**2.4);
    }, 0);
    for (const node of document.querySelectorAll('body *')) {
      if (!node.getClientRects().length) continue;
      if (!node.matches('input') && ![...node.childNodes].some(n => n.nodeType === 3 && n.data.trim())) continue;
      let bg = node;
      while (bg.parentElement && getComputedStyle(bg).backgroundColor === 'rgba(0, 0, 0, 0)') bg = bg.parentElement;
      const a = lum(getComputedStyle(node).color), b = lum(getComputedStyle(bg).backgroundColor);
      if ((Math.max(a,b)+.05)/(Math.min(a,b)+.05) < 4.5) errors.push('contrast: ' + node.tagName);
    }
    return errors;
  });
  assert.deepEqual(problems, []);
}

async function exercise(browser, width, height, colorScheme) {
  const server = await startAdmin();
  await seedQuota(server.env);
  const context = await browser.newContext({ viewport: {width,height}, colorScheme });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [], seen = new Set(), clicked = new Set();
  const key = el => `${location.pathname}${document.querySelector('form') ? ':login' : ''} :: ${el.getAttribute('href') || el.name || el.textContent.trim()}`;
  const inventory = async () => {
    for (const el of await page.locator(controls).all()) if (await el.isVisible()) seen.add(await el.evaluate(key));
  };
  const click = async selector => {
    const el = typeof selector === 'string' ? page.locator(selector) : selector;
    const name = await el.evaluate(key);
    await el.click();
    clicked.add(name);
  };
  const themes = async () => {
    for (const mode of ['light','dark','system']) {
      await click(`.choices button[value="${mode}"]`);
      assert.equal(await page.locator('html').getAttribute('data-theme'), mode);
      await scan(page);
    }
  };
  async function tabWalk() {
    const targets = await page.locator(controls).all();
    for (const el of targets) {
      if (!await el.isVisible() || !await el.isEnabled()) continue;
      await page.keyboard.press('Tab');
      assert.ok(await el.evaluate(e => e === document.activeElement), 'unexpected tab order');
      assert.ok(await el.evaluate(e => e.matches(':focus-visible') && getComputedStyle(e).outlineStyle !== 'none'), 'missing focus ring');
    }
  }
  let api = 0;
  const chunks = [];
  let perDocument = new Set(), retryDocument;
  const catalogBodies = new Map();
  await stubCatalog(page,catalogBodies);
  page.on('pageerror', e => errors.push(e.name));
  page.on('request', req => {
    if(req.isNavigationRequest() && req.frame()===page.mainFrame())perDocument=new Set();
    const chunk = new URL(req.url()).pathname.match(/^\/admin\/assets\/(agents|keys|commands|server|signin|backups|checks|usage|events|gallery|preference)\.[a-f0-9]{20}\.js$/);
    if (chunk) {
      const name=chunk[1];
      if(perDocument.has(name) && !(perDocument===retryDocument && name==='agents' && chunks.length===1))
        errors.push('duplicate section in one document: '+name);
      perDocument.add(name);
      chunks.push(name);
    }
    if (/^\/admin\/(api|next-data)\//.test(new URL(req.url()).pathname)) api++;
  });
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', e => console.error('CSP:', e.violatedDirective));
  });
  page.on('console', msg => { if (msg.text().includes('CSP:') || msg.text().includes('CANARY')) errors.push('console'); });
  try {
    const root = server.base + '/admin/next';
    const stop = 'header button.danger';
    const stopSheet = 'dialog[aria-labelledby="stop-title"]';
    const signIn = async (password = server.password) => {
      for (const [name,value] of [['passcode',server.passcode],['password',password]]) {
        await click(`[name=${name}]`);
        await page.locator(`[name=${name}]`).fill(value);
      }
      await click('form button');
    };
    const screenshot = name => page.screenshot({path:join(out, `${width}x${height}-${colorScheme}-${name}.png`)});
    const login = await page.goto(root);
    const loginBytes = (await login.body()).length;
    assert.ok(loginBytes <= 4000);
    await inventory();
    await tabWalk();
    await themes();
    assert.equal(api, 0);
    const wrong = page.waitForResponse(r => r.url().endsWith('/admin/login'));
    await signIn('wrong fixture password');
    assert.equal((await wrong).status(),401);
    await page.getByText('Sign-in failed. Check your details.', {exact:true}).waitFor();
    await page.route('**/admin/login', r => r.fulfill({status:429, json:{error:'rate limited'}}), {times:1});
    await signIn();
    await page.getByText('Too many attempts. Try later.', {exact:true}).waitFor();
    await scan(page);
    // Fields have been reset; no credential values are in the artifact.
    await screenshot('login');
    const before = server.outbound.length;
    const shell = page.waitForResponse(r => r.url() === root && r.request().isNavigationRequest());
    await signIn();
    const shellBytes = (await (await shell).body()).length;
    await page.locator('.metric strong >> nth=0').waitFor();
    assert.equal(await page.locator('.metric strong').first().textContent(),'91000');
    assert.equal(await page.locator('.tiles a').count(),4);
    assert.ok(await page.locator('.inbox a').count());
    const firstViewApiCalls = api;
    const github = server.outbound.slice(before).filter(line => /github\.com/i.test(line)).length;
    console.log({width,height,colorScheme,loginBytes,shellBytes,api,github});
    assert.ok(shellBytes <= 3000 && api > 0 && api <= 3);
    assert.equal(github, 0);
    await scan(page);
    await screenshot('home');
    await page.evaluate(() => {
      const append = document.head.append.bind(document.head);
      let first;
      window.sharedChecks = [];
      document.head.append = (...nodes) => {
        for (const script of nodes) {
          if (!script.shared) continue;
          const store = script.shared.drafts;
          first ||= store;
          window.sharedChecks.push([script.src.split('/').pop().split('.')[0],store instanceof WeakMap && store === first]);
        }
        return append(...nodes);
      };
    });
    assert.deepEqual(chunks, []);
    retryDocument=perDocument;
    await page.route('**/admin/assets/agents.*.js', r => r.abort(), {times:1});
    await page.evaluate(() => { window.phase6bMarker = true; });
    await click('nav a[href="/admin/next/agents"]');
    await page.waitForURL(root + '/agents');
    assert.ok(await page.evaluate(() => window.phase6bMarker), 'navigation reloaded the document');
    assert.equal(await page.locator('h1').textContent(),'Agents');
    assert.equal(await page.locator('h1').evaluate(el => el === document.activeElement),true);
    await click(page.getByRole('button',{name:'Retry Agents',exact:true}));
    await page.locator('input[name=agents]').waitFor();
    assert.deepEqual(chunks,['agents','agents']);
    await click('nav a[href="/admin/next/access"]');
    await page.locator('.keys input[type=password]').waitFor();
    assert.deepEqual(await page.evaluate(()=>window.sharedChecks),[['agents',true],['agents',true],['keys',true]]);
    await page.goBack();
    await page.locator('input[name=agents]').waitFor();
    await page.goBack();
    assert.equal(await page.locator('h1').textContent(),'Home');
    await page.goForward();
    assert.equal(await page.locator('h1').textContent(),'Agents');
    assert.ok(await page.evaluate(() => window.phase6bMarker));
    for (const [id, label, classic] of [...routes(), ['more/components','Components',null]]) {
      const current = root + '/' + id;
      const usagePattern = '**/admin/api/usage?**';
      const usageIds = [];
      if (id === 'agents') {
        await page.route(usagePattern, route => {
          const conn = new URL(route.request().url()).searchParams.get('conn');
          usageIds.push(conn);
          return route.fulfill({json:{enabled:true,filter:{conn},totals:{calls:17,refused:2},series:{points:[{t:'2026-12-20',calls:17}]}}});
        });
      }
      const compared = new Set();
      let expected, polls = 0, replacements = 0, confirmed = false;
      if (id === 'access') {
        expected = await classicRequests(page,server.base);
        const compare = req => {
          if (req.method() !== 'POST') return;
          const kind = req.postDataJSON().action;
          if (!expected.has(kind)) return;
          if (!req.postDataBuffer().equals(expected.get(kind))) errors.push('wire mismatch: ' + kind);
          compared.add(kind);
        };
        await page.route('**/admin/api/rates', r=>r.fulfill({json:{rate:{totals:{remaining:4123,limit:5000},identities:[
          {kind:'app',name:'reserve',app_id:'77',installation_id:'1',remaining:4123,limit:5000},
          {kind:'connect_app_installation',name:'publicorg',app_id:'6158491',installation_id:'21',state:'pending',permissions:{issues:'read'}},
          {kind:'extra_app',name:'full',full_app:true,app_id:'6220612',installation_id:'11',permissions:{contents:'write'}}
        ]}}}));
        await page.route('**/admin/api/connect', r => {
          compare(r.request());
          return r.fulfill({json:{ok:true,...connectFixture}});
        });
        await page.route('**/admin/api/tokens', r => {
          const req = r.request();
          compare(req);
          const post = req.method() === 'POST' ? req.postDataJSON() : {};
          if (post.action === 'class' && post.name === 'extra' && !post.confirm)
            return r.fulfill({status:409,json:{confirm:true,error:'Confirm wider App access'}});
          if (post.action === 'class' && post.name === 'extra') confirmed = post.confirm === true;
          if (post.action === 'device_start') return r.fulfill({json:{ok:true,user_code:'PAIR-TEST',verification_uri:'https://github.com/login/device',expires_in:900,interval:5}});
          if (post.action === 'device_poll') {
            if (!polls++) return r.fulfill({json:{pending:true,interval:6}});
            return r.fulfill({json:{...keysFixture(),login:'example'}});
          }
          if (req.method() === 'POST' && req.postDataJSON().action === 'replace') {
            const body = req.postDataJSON();
            if (Object.keys(body).join(',') !== 'action,name,token' || body.name !== 'sample' || body.token !== 'CANARY_NEW_KEY') errors.push('replacement body');
            if (++replacements > 1) return r.fulfill({status:replacements === 2 ? 400 : 404,json:{error:'Refusal ' + replacements}});
            return r.fulfill({json:{ok:true,replaced:{name:'sample',account:'fixture',expires:'2030-01-01'}}});
          }
          return r.fulfill({json:keysFixture()});
        });
      }
      await page.goto(current);
      assert.equal(await page.locator('h1').textContent(), label);
      if (id === 'home') await page.locator('.metric strong >> nth=0').waitFor();
      if (id === 'agents') await page.locator('input[name=agents]').waitFor();
      if (id === 'access') await page.locator('.keys input[type=password]').waitFor();
      if (id === 'commands') await page.getByText('2 of 3 commands allowed',{exact:true}).waitFor();
      if (id === 'more/components') await page.getByRole('button',{name:'List',exact:true}).waitFor();
      const entry={agents:'agents',access:'keys',commands:'commands','more/components':'gallery'}[id];
      assert.deepEqual([...perDocument],entry?[entry]:[]);
      await inventory();
      await tabWalk();
      await themes();
      await click('body > aside.ui-choice button');
      await click('dialog[open] button:text-is("Cancel")');
      assert.ok(perDocument.has('preference'));
      const back=page.locator('body > aside.ui-choice a');
      assert.equal(await back.getAttribute('href'),'/admin/classic');
      // Exercise without discarding this page's fixtures. Follow the real link below.
      await back.evaluate(a=>a.addEventListener('click',e=>e.preventDefault(),{once:true}));
      await click(back);
      for (const [target] of routes()) {
        const next = '/admin/next/' + target;
        await click(`nav a[href="${next}"]`);
        await page.waitForURL(server.base + next);
        if (current !== server.base + next) {
          await page.goBack();
          await page.waitForURL(current);
        }
      }
      const openStop = async () => {
        await click(stop);
        await page.locator(`${stopSheet} input[name=commands]`).waitFor();
      };
      const button = text => page.getByRole('button',{name:text,exact:true});
      await openStop();
      await scan(page);
      await page.keyboard.press('Shift+Tab');
      assert.ok(await button('Stop now').evaluate(el => el === document.activeElement));
      await page.keyboard.press('Tab');
      assert.ok(await button('Cancel').evaluate(el => el === document.activeElement));
      await page.keyboard.press('Escape');
      await page.locator(stopSheet).waitFor({state:'detached'});
      assert.ok(await page.locator(stop).evaluate(el => el === document.activeElement));
      await openStop();
      await click(button('Cancel'));
      await page.locator(stopSheet).waitFor({state:'detached'});
      if (id === 'home') {
        await click('[role=switch]');
        assert.equal(await page.locator('[role=switch]').getAttribute('aria-checked'),'false');
        await click('[role=switch]');
        await page.route('**/admin/api/home', r => r.fulfill({status:503,body:'unavailable'}), {times:1});
        await click(button('Refresh'));
        await button('Retry').waitFor();
        await inventory();
        await scan(page);
        await click(button('Retry'));
        await page.locator('.metric strong').first().waitFor();
        // Follow each actual link, including repeated destinations in separate alerts.
        for (const selector of ['.tiles a','.inbox a','a:text-is("Edit quota settings")']) {
          const links = page.locator(selector);
          const count = await links.count();
          assert.ok(count);
          for (let i=0;i<count;i++) {
            const anchor = links.nth(i);
            const href = await anchor.getAttribute('href');
            assert.match(href,/^\/admin(?:\/|$)/);
            await click(anchor);
            await page.waitForURL(server.base + href);
            await page.goto(current);
            await page.locator('.metric strong').first().waitFor();
          }
        }
        const submit = async name => {
          const loaded = page.waitForEvent('domcontentloaded');
          await click(button(name));
          await loaded;
          await page.locator('.metric strong').first().waitFor();
        };
        await openStop();
        await inventory();
        await click('dialog input[name=commands]');
        await click('dialog input[name=code]');
        await click(button('Save scope'));
        await page.getByText('Scope saved.',{exact:true}).waitFor();
        await submit('Stop now');
        assert.equal(server.stored().code_guard.lock,true);
        const original = server.stored().paused.ids;
        assert.ok(original.length >= 2);
        server.env.MCP_KEY += ',new-browser-fixture';
        await openStop();
        await inventory();
        await submit('Stop again');
        const remembered = server.stored().paused.ids;
        assert.equal(remembered.length,original.length+1);
        await openStop();
        await inventory();
        await scan(page);
        for (const [i,key] of remembered.entries()) {
          const selector = `dialog input[name="${key}"]`;
          await click(selector);
          if (i) await click(selector);
        }
        await submit('Resume');
        assert.ok(!server.stored().paused);
        for (const [i,key] of remembered.entries()) assert.equal(server.stored().connections[key].enabled,i!==0);
        await click(button('Session'));
        await page.locator('#minutes').waitFor();
        await inventory();
        await scan(page);
        await click('dialog a');
        assert.ok(await page.locator('#minutes').evaluate(el => el === document.activeElement));
        await click('#minutes');
        await page.fill('#minutes','45');
        await click(button('Save length'));
        await page.getByText('Saved for new logins and renewals.').waitFor();
        await click(button('Stay logged in'));
        await page.getByText('Session renewed.').waitFor();
        assert.match(await page.locator('dialog strong').textContent(),/Time left: 4[45]:/);
        await click(button('Cancel'));
        await page.locator('dialog').waitFor({state:'detached'});
      }
      if (id === 'more/components') {
        const control = label => `button:text-is("${label}")`;
        for (const label of ['List','Detail','Alpha','Beta']) await click(control(label));
        await inventory();
        for (const label of ['Remove Alpha','Remove Beta']) await click(control(label));
        await click('input[type=search]');
        await page.locator('input[type=search]').fill('Custom');
        await inventory();
        await click(control('Add typed label'));
        await inventory();
        await click(control('Remove Custom'));
        await click(control('Retry example'));
        await click('[role=switch]');
        await click(control('Review and save'));
        await inventory();
        await scan(page);
        await click(control('Cancel review'));
        await click(control('Review and save'));
        await click(control('Save example'));
        await inventory();
        await click(control('Undo'));
        await scan(page);
        await screenshot('components');
      }
      if (id === 'agents') {
        const search = page.locator('input[name=agents]');
        const rows = page.locator('main .card a');
        await search.waitFor();
        await click(search);
        await search.fill('no-such-agent-76021');
        await page.getByText('No matching agents').waitFor();
        await search.fill('');
        for (const filter of ['On','Off','Stopped','Timed','All']) {
          await click(button(filter));
          assert.equal(await button(filter).getAttribute('aria-pressed'),'true');
          for (const card of await page.locator('main .card:visible').all()) {
            if (filter === 'Timed') assert.match(await card.textContent(), /expires in/);
            else if (filter !== 'All') assert.equal(await card.locator('.pill').textContent(),filter);
          }
          await scan(page);
        }
        const links = await rows.evaluateAll(nodes => nodes.map(node => node.pathname));
        assert.ok(links.length);
        await screenshot('agents');
        for (const [index,path] of links.entries()) {
          const conn = decodeURIComponent(path.split('/').at(-1));
          await search.fill(conn);
          assert.equal(await page.locator('main .card:visible').count(),1);
          await click(page.locator(`main a[href="${path}"]`));
          await page.waitForURL(server.base + path);
          await page.locator('main dl').waitFor();
          assert.equal(usageIds.length,index);
          for (const control of await page.locator('main section').first().locator(controls).all()) seen.add(await control.evaluate(key));
          await scan(page);
          await click(button('Activity'));
          await page.getByText('Calls: 17',{exact:true}).waitFor();
          await page.getByText('Refused calls: 2',{exact:true}).waitFor();
          assert.equal(usageIds[index],conn);
          await scan(page);
          await click(button('History'));
          await page.locator('main h3:text-is("History")').waitFor();
          await scan(page);
          await click(button('Settings'));
          assert.equal(await page.locator('main dt').count(),19);
          await click(button('Edit'));
          await click(button('Discard draft'));
          const edit = page.getByText('Edit on the classic page',{exact:true});
          assert.equal(await edit.getAttribute('href'),'/admin/connections#:~:text=' + encodeURIComponent(conn));
          await click(edit);
          await page.waitForURL(url => url.pathname === '/admin/connections');
          await page.locator(`tr[data-id="${conn}"]`).waitFor();
          await page.goto(server.base + path);
          await click(page.getByText('Back to agents',{exact:true}));
          await page.waitForURL(current);
          await search.waitFor();
        }
        await page.unroute(usagePattern);
        await page.route('**/admin/api/connection?list=1', r => r.fulfill({status:503,body:''}), {times:1});
        await page.reload();
        await button('Retry').waitFor();
        await inventory();
        await click(button('Retry'));
        await search.waitFor();
        const setup = page.getByRole('dialog',{name:'New agent'});
        const editor = page.getByRole('dialog',{name:'Edit agent'});
        const review = page.getByRole('dialog',{name:'Review and save'});
        const entered = 'a0b1c2d3e4f50617';
        const fill = async (container,name,value) => {
          const field = container.locator(`input[name="${name}"]`);
          await click(field);
          await field.fill(value);
        };
        const inspect = async container => {
          for (const control of await container.locator(controls).all()) {
            if (await control.isVisible() && await control.isEnabled()) seen.add(await control.evaluate(key));
          }
          await scan(page);
        };
        const commit = async name => {
          const loaded = page.waitForEvent('domcontentloaded');
          await click(button(name));
          await loaded;
        };
        await click(button('New agent'));
        await click(button('Cancel setup'));
        await click(button('New agent'));
        await fill(setup,'id',entered);
        await fill(setup,'label','Review fixture');
        await inspect(setup);
        await click(button('Next'));
        await click(button('Previous'));
        await click(button('Next'));
        await inspect(setup);
        for (const choice of ['full','read-write','read-only']) await click(setup.locator(`button:text-is("${choice}")`));
        await click(button('Next'));
        await fill(setup,'repos','org/one');
        await inspect(setup);
        await click(button('Add typed label'));
        await click(button('Remove org/one'));
        await fill(setup,'repos','org/one');
        await click(button('Add typed label'));
        await click(button('Next'));
        await inspect(setup);
        for (const identity of ['user','reserve','auto']) await click(setup.locator(`button:text-is("${identity}")`));
        await fill(setup,'extra_tokens','none');
        await fill(setup,'token_access','main');
        await click(button('Review setup'));
        await button('Save changes').waitFor();
        await scan(page);
        assert.match(await review.textContent(), /once connected/);
        await commit('Save changes');
        await page.locator('main dl').waitFor();
        const created = server.stored().connections[entered];
        assert.equal(created.label,'Review fixture');
        assert.equal(created.tier,'read-only');
        assert.deepEqual(created.repos,['org/one']);
        assert.deepEqual(created.token_access,['main']);
        assert.equal(created.extra_tokens,'none');
        await click(button('Edit'));
        await inspect(editor);
        for (const field of await editor.locator('input').all()) await click(field);
        for (const choice of await editor.locator('.choices button').all()) await click(choice);
        for (const toggle of await editor.getByRole('switch').all()) { await click(toggle); await click(toggle); }
        await click(button('Remove org/one'));
        await click(button('org/one'));
        await fill(editor,'repos','org/two');
        await click(button('Add typed label'));
        await click(button('Remove org/two'));
        await click(editor.locator('button:text-is("auto")'));
        await fill(editor,'full_app','5');
        await click(button('Review and save'));
        await button('Save changes').waitFor();
        assert.ok(await review.evaluate(node=>node.classList.contains('agent-risk')));
        await scan(page);
        await page.keyboard.press('Shift+Tab');
        assert.ok(await button('Save changes').evaluate(node=>node===document.activeElement));
        await page.keyboard.press('Tab');
        assert.ok(await button('Cancel review').evaluate(node=>node===document.activeElement));
        await page.keyboard.press('Escape');
        await review.waitFor({state:'hidden'});
        assert.equal(await editor.locator('[name=full_app]').inputValue(),'5');
        await click(button('Review and save'));
        await button('Save changes').waitFor();
        await click(button('Cancel review'));
        await click(button('Discard draft'));
        assert.deepEqual(server.stored().connections[entered],created);
        await click(button('Edit'));
        await fill(editor,'calls_per_minute','12');
        // Simulate another tab changing two fields; neither choice writes.
        const concurrent = server.stored();
        concurrent.connections[entered].label = 'Changed elsewhere';
        concurrent.connections[entered].listing = 'compact';
        server.m.set('profiles', JSON.stringify(concurrent));
        await click(button('Review and save'));
        await click(button('Use current').first());
        await click(button('Keep mine').first());
        assert.equal(await editor.locator('[name=calls_per_minute]').inputValue(),'12');
        // Capture the real classic serialization without letting it change the fixture.
        const classicPage = await page.context().newPage();
        classicPage.setDefaultTimeout(8000);
        classicPage.on('dialog', dialog => dialog.accept());
        const saveURL = server.base + '/admin/api/connection';
        const isSave = req => req.url() === saveURL && req.method() === 'POST';
        let classicBytes;
        try {
          await classicPage.route(saveURL, r => r.fulfill({status:400,json:{error:'fixture only'}}));
          await classicPage.goto(server.base + '/admin/connections');
          await classicPage.locator(`#rows tr[data-id="${entered}"] code`).first().click();
          await classicPage.locator('#cpb [data-k=calls_per_minute]').fill('12');
          await classicPage.locator('#cpb [data-k=listing]').selectOption({value:''});
          const captured = classicPage.waitForRequest(isSave);
          await classicPage.locator('#cpb [data-a=save]').click();
          classicBytes = (await captured).postDataBuffer();
          assert.match(JSON.parse(classicBytes.toString()).expected_row_rev,/^[0-9a-f]{64}$/);
        } finally {
          await classicPage.close();
        }
        const submitted = page.waitForRequest(isSave);
        await click(button('Review and save'));
        assert.deepEqual((await submitted).postDataBuffer(),classicBytes);
        assert.equal(await review.count(),0);
        await button('Undo').waitFor();
        assert.deepEqual(server.stored().connections[entered],{...created,label:'Changed elsewhere',calls_per_minute:12});
        await click(button('Undo'));
        await commit('Save changes');
        await page.locator('main dl').waitFor();
        assert.deepEqual(server.stored().connections[entered],concurrent.connections[entered]);

        // Synthetic OAuth profile only: no provider calls, refresh tokens or live sign-ins.
        const oauthId = '8b8b8b8b8b8b8b8b';
        const fixture = server.stored();
        fixture.connections[oauthId] = {...created,label:'OAuth: Fixture',oauth_idle_days:30,
          full_app:{max_risk:3,allow:[],deny:[]},expires_at:'2099-12-01T04:05:06.789Z'};
        server.m.set('profiles',JSON.stringify(fixture));
        const localExpiry = '2098-06-15T12:34';
        const isoExpiry = await page.evaluate(value=>new Date(value).toISOString(),localExpiry);
        const other = await context.newPage();
        other.setDefaultTimeout(8000);
        other.on('dialog',dialog=>dialog.accept());
        try {
          await other.route(saveURL,r=>r.fulfill({status:400,json:{error:'fixture only'}}));
          await other.goto(server.base+'/admin/connections');
          await other.locator(`#rows tr[data-id="${oauthId}"] code`).first().click();
          await other.locator('#cpb [data-k=expires_at]').fill(localExpiry);
          await other.locator('#cpb [data-k=full_app]').fill('2');
          await other.locator('#cpb [data-k=oauth_idle_days]').fill('14');
          const captured = other.waitForRequest(isSave);
          await other.locator('#cpb [data-a=save]').click();
          classicBytes = (await captured).postDataBuffer();
        } finally { await other.close(); }
        await page.goto(current+'/'+oauthId);
        await click(button('Edit'));
        await fill(editor,'expires_at',isoExpiry);
        await fill(editor,'full_app','2');
        await fill(editor,'oauth_idle_days','14');
        const oauthSave = page.waitForRequest(isSave);
        await click(button('Review and save'));
        assert.deepEqual((await oauthSave).postDataBuffer(),classicBytes);
        await button('Undo').waitFor();
        assert.equal(await review.count(),0);
        assert.deepEqual(server.stored().connections[oauthId],{...fixture.connections[oauthId],
          full_app:{max_risk:2,allow:[],deny:[]},expires_at:isoExpiry,oauth_idle_days:14});
        await click(page.getByText('Back to agents',{exact:true}));
        await search.waitFor();
        const checks = page.locator('main input[type=checkbox]');
        const selected = await checks.evaluateAll(nodes=>nodes.map(node=>node.name.slice(7)));
        assert.ok(selected.length>=2);
        for (const checkbox of await checks.all()) await click(checkbox);
        const beforeBulk = server.stored().connections;
        await click(button('Review switch off'));
        await button('Switch off selected').waitFor();
        await scan(page);
        assert.equal(await review.locator('h3').count(),selected.length);
        for (const key of selected) assert.ok((await review.textContent()).includes(key));
        await commit('Switch off selected');
        await search.waitFor();
        for (const key of selected) {
          assert.deepEqual(server.stored().connections[key],{...beforeBulk[key],enabled:false});
          assert.equal(server.stored().history[key][0].profile.enabled,true);
        }
      }
      if (id === 'access') {
        const checkKeys = async () => {
          assert.ok(!(await page.content()).includes('CANARY_HIDDEN'));
          assert.ok(!(await page.content()).includes('CANARY_NEW_KEY'));
          assert.ok(!(await page.locator('body').innerText()).includes('CANARY_NEW_KEY'));
        };
        const visitFields = async () => {
          for (const field of await page.locator('.keys input,.keys select,.keys textarea').all()) await click(field);
        };
        await click(button('Tokens'));
        await visitFields();
        await click(button('Show token'));
        await click(button('Hide token'));
        await page.getByLabel('Token name',{exact:true}).fill('fresh');
        await page.getByLabel('New token value').fill('CANARY_NEW_KEY');
        await click(button('Add token'));
        assert.equal(await page.getByLabel('New token value').inputValue(), '');
        await checkKeys();
        await click(button('Save change'));
        await page.locator('dialog').waitFor({state:'hidden'});
        await checkKeys();
        await click(button('Replace token'));
        await click(button('Show Replacement value'));
        await click(button('Hide Replacement value'));
        await click(button('Cancel replacement'));
        await click(button('Replace token'));
        assert.match(await page.locator('dialog[open]').innerText(), /Eligible profiles:/);
        const replacement = page.locator('dialog[open] input[type=password]');
        await click(replacement);
        await replacement.fill('CANARY_NEW_KEY');
        await click(button('Review and save'));
        await page.getByText('Replace token: sample',{exact:true}).waitFor();
        await page.locator('dialog input').waitFor({state:'detached'});
        await checkKeys();
        await click(button('Save change'));
        await page.getByText(/Expires: 2030-01-01/).waitFor();
        for (const n of [2,3]) {
          await click(button('Replace token'));
          await replacement.fill('CANARY_NEW_KEY');
          await click(button('Review and save'));
          await click(button('Save change'));
          await page.getByText('Refused, nothing changed. Refusal ' + n,{exact:true}).waitFor();
        }
        await checkKeys();
        for (const label of ['Save preference','Save scope and class','Remove token']) {
          await click(button(label));
          await click(button('Cancel review'));
        }
        await click(button('Routing'));
        await inventory();
        await visitFields();
        for (const label of ['Save default','Save groups','Save internal routing']) {
          await click(button(label));
          await click(button('Cancel review'));
        }
        await page.getByLabel('rules',{exact:true}).fill('demo/* = reserve');
        await click(button('Save rules'));
        await click(button('Save change'));
        await click(button('Undo'));
        await click(button('Cancel review'));
        await click(button('Apps'));
        await button('Approve publicorg #21').waitFor();
        await page.locator('article').filter({hasText:'Reserve App'}).getByText(/4123 left/).waitFor();
        await page.locator('article').filter({hasText:'6158491'}).filter({hasText:'pending'}).getByText(/issues: read/).waitFor();
        await page.locator('article').filter({hasText:'6220612'}).filter({hasText:'Full App'}).getByText(/contents: write/).waitFor();
        await scan(page);
        await visitFields();
        const saveKey = async label => {
          await click(button(label));
          await click(button('Save change'));
          await page.locator('dialog[open]').waitFor({state:'hidden'});
        };
        const refreshed = page.waitForResponse(r => r.url().endsWith('/admin/api/tokens') && r.request().method() === 'GET');
        await click(button('Refresh installations'));
        await refreshed;
        await button('Approve team #11').waitFor();
        for (const title of ['PEM key','Client secret']) {
          await click(button('Show ' + title));
          await click(button('Hide ' + title));
        }
        await page.locator('[name="App name"]').fill('second');
        await page.locator('[name="App ID"]').fill('123');
        await page.locator('[name="PEM key"]').fill(fixturePem);
        await saveKey('Add App');
        await page.locator('[name="Class for extra"]').selectOption('read');
        await click(button('Save scope and class'));
        await click(button('Save change'));
        await page.getByText('Confirm wider App access').waitFor();
        await click(button('Confirm access'));
        await page.locator('dialog[open]').waitFor({state:'hidden'});
        assert.ok(confirmed);
        for (const label of ['Approve team #11','Revoke past #12','Approve publicorg #21','Revoke former #22','Save client secret','Disable sign-in','Remove example']) await saveKey(label);
        for (const label of ['Install','Settings','Create a new App via classic']) {
          const anchor = page.getByRole('link',{name:label,exact:true});
          await anchor.evaluate(a => a.addEventListener('click', e => e.preventDefault(),{once:true}));
          await click(anchor);
        }
        // Advance only the synthetic device poll timers. Do not change the app clock.
        await page.evaluate(() => {
          const real = window.setTimeout, clear = window.clearTimeout;
          const pending = new Map();
          window.pollDelays = [];
          window.setTimeout = (fn, delay, ...args) => {
            if (delay === 5000 || delay === 6000) {
              window.pollDelays.push(delay);
              const id = -window.pollDelays.length;
              pending.set(id,fn);
              return id;
            }
            return real(fn, delay, ...args);
          };
          window.clearTimeout = id => { if (!pending.delete(id)) clear(id); };
          window.advancePoll = async () => {
            if (pending.size !== 1) throw Error('Expected exactly one poll timer');
            const [[id,fn]] = pending;
            pending.delete(id);
            await fn();
          };
          window.restoreTimers = () => { window.setTimeout = real; window.clearTimeout = clear; };
        });
        await click(button('Sign in a user'));
        await page.getByText('PAIR-TEST').waitFor();
        await click(button('Cancel sign-in'));
        await page.locator('dialog[aria-label^="Device sign-in"]').waitFor({state:'detached'});
        await click(button('Sign in a user'));
        await page.getByText('PAIR-TEST').waitFor();
        const github = page.getByRole('link',{name:'Open GitHub'});
        await github.evaluate(a => a.addEventListener('click',e=>e.preventDefault(),{once:true}));
        await click(github);
        await page.evaluate(async () => { await window.advancePoll(); await window.advancePoll(); });
        await page.getByText('example signed in',{exact:true}).waitFor();
        assert.deepEqual(await page.evaluate(() => { window.restoreTimers(); return window.pollDelays; }),[5000,5000,6000]);
        assert.equal(polls,2);
        assert.equal(expected.size,9);
        assert.deepEqual(compared,new Set(expected.keys()));
        await page.unroute('**/admin/api/connect');
        await page.unroute('**/admin/api/rates');
        await click(button('Tokens'));
        await checkKeys();
        await page.unroute('**/admin/api/tokens');
      }
      if (id === 'commands') {
        const reference = await classicCatalog(context,server.base);
        await click(button('Refresh levels'));
        await page.getByText('2 of 3 commands allowed',{exact:true}).waitFor();
        const control = name => page.locator(`main [name="${name}"]`);
        const fillControl = async (name,value) => {
          await click(control(name));
          await control(name).fill(value);
        };
        assert.equal(await control('max_risk').inputValue(),'5');
        await click(control('server-app'));
        await click(control('server-access'));
        await click(button('Check installations'));
        await page.getByText('1 approved installations',{exact:true}).waitFor();
        const setReply = page.waitForResponse(r=>r.url().endsWith('/admin/api/fullapp') && r.request().method()==='POST' && r.request().postDataJSON().action==='set');
        await click(button('Save server access'));
        await click(button('Confirm and continue'));
        await setReply;
        await page.getByText('2 of 3 commands allowed',{exact:true}).waitFor();
        await click(button('Switch off now'));
        await click(button('Cancel'));
        const conn = '0000000000000001';
        const profile = {label:'Example',tier:'read-only',enabled:true,full_app:{max_risk:2,allow:[],deny:['delete-*']}};
        const detail = server.base+'/admin/api/connection?id='+conn;
        const preview = server.base+'/admin/next-data/agent-review';
        const save = server.base+'/admin/api/connection';
        let saved;
        await page.route(detail,r=>r.fulfill({json:{id:conn,profile}}));
        await page.route(preview,r=>r.fulfill({json:{current:profile,after:{...profile,full_app:{...profile.full_app,max_risk:4}},
          assessment:{level:'danger',items:[{level:'danger',text:'Wider fixture access'}]}}}));
        await page.route(save,r=>{ saved=r.request().postDataJSON(); return r.fulfill({json:{ok:true}}); });
        await click(control('level-'+conn));
        await control('level-'+conn).selectOption('4');
        await fillControl('rules-'+conn,'-delete-*');
        await page.getByText('Draft: 2 of 3 commands allowed',{exact:true}).waitFor();
        await click(button('Review level for '+conn));
        await page.locator('dialog.agent-risk').getByText('Wider fixture access').waitFor();
        assert.equal(saved,undefined);
        await click(button('Save changes'));
        await page.locator('dialog[open]').waitFor({state:'hidden'});
        assert.equal(saved.profile.full_app,'4 -delete-*');
        for (const path of [detail,preview,save]) await page.unroute(path);
        await click('main input[name=find]');
        await page.locator('main input[name=find]').fill('/issues');
        for (const [name,value] of [['permission','issues'],['kind','R'],['max_risk','2']]) {
          const field = page.locator(`main select[name="${name}"]`);
          await click(field);
          await field.selectOption(value);
        }
        await click(button('Find'));
        await page.getByText('list-issues',{exact:true}).waitFor();
        await scan(page);
        await click(button('Use list-issues'));
        for (const [name,value] of [['path.owner','example'],['query.page','2'],['rest-account','example'],['rest-query','{"limit":3}'],['rest-body','{"other":false}']]) await fillControl(name,value);
        await click(control('body.active'));
        await control('body.active').selectOption('true');
        assert.ok(await button('Run list-issues').isDisabled());
        await click(button('Dry run list-issues'));
        await button('Run list-issues').waitFor();
        await click(page.locator('main summary').filter({hasText:'View filtered JSON'}).first());
        assert.ok(!(await page.content()).includes('CANARY_'));
        await click(button('Run list-issues'));
        await click(button('Cancel'));
        await fillControl('rest-account','changed');
        assert.ok(await button('Run list-issues').isDisabled());
        await fillControl('graphql','query { viewer { login } }');
        await fillControl('graphql-variables','{}');
        await fillControl('graphql-account','example');
        await click(button('Dry run GraphQL'));
        await page.getByText(/Preview ready · Risk 2/).waitFor();
        for (const key of ['count','find','schema','run','graphql','accounts','set']) {
          assert.ok(reference.has(key));
          assert.deepEqual(catalogBodies.get(key),reference.get(key));
        }
        await click(button('Use fixture-write'));
        await page.locator('article').filter({hasText:'fixture-write'}).locator('[name="path.owner"]').fill('example');
        await click(button('Dry run fixture-write'));
        await click(button('Run fixture-write'));
        await page.locator('dialog.agent-risk').waitFor();
        await click(page.locator('dialog.agent-risk').getByRole('button',{name:'Cancel',exact:true}));
        await page.getByText('Not run - cancelled',{exact:true}).waitFor();
        assert.ok(!catalogBodies.has('run-confirmed'));
        await click(button('Run fixture-write'));
        await click(button('Confirm and continue'));
        await page.getByText('Request completed.',{exact:true}).waitFor();
        assert.equal(JSON.parse(catalogBodies.get('run-confirmed')).dry_run,false);
        assert.equal(JSON.parse(catalogBodies.get('run-confirmed')).confirm,true);
        for(const key of ['run','graphql'])assert.equal(JSON.parse(catalogBodies.get(key)).confirm,undefined);
        await fillControl('graphql','mutation Fixture { synthetic }');
        await click(button('Dry run GraphQL'));
        await click(button('Run GraphQL'));
        await page.locator('dialog.agent-risk').getByText(/Risk 5/).waitFor();
        assert.ok(!catalogBodies.has('graphql-confirmed'));
        await click(button('Confirm and continue'));
        await page.locator('dialog[open]').waitFor({state:'hidden'});
        await page.getByText('Request completed.',{exact:true}).nth(1).waitFor();
        assert.equal(JSON.parse(catalogBodies.get('graphql-confirmed')).confirm,true);
        await page.route('**/admin/api/fullapp',r=>r.fulfill({status:403,json:{error:'Policy denied: token=CANARY_REFUSAL'}}),{times:1});
        await click(button('Dry run GraphQL'));
        await page.getByText(/Refused: Policy denied/).waitFor();
        assert.ok(await button('Run GraphQL').isDisabled());
        assert.ok(!(await page.content()).includes('CANARY_'));
        assert.ok(chunks.includes('commands') && chunks.includes('keys'));
      }
      if (id==='more') {
        const reference=await classicMore(context,server.base);
        const sent=new Map();
        await stubMore(page,sent);
        const control=name=>page.locator(`main [name="${name}"]`);
        async function change(name,value) {
          await click(control(name));
          await control(name).fill(value);
        }
        async function review(label,save=true) {
          await click(button(label));
          await click(button(save?'Apply change':'Cancel review'));
          await page.locator('dialog[open]').waitFor({state:'hidden'});
        }
        const match=key=>{
          assert.ok(reference.has(key)&&sent.has(key),key);
          assert.equal(sent.get(key).toString('utf8'),reference.get(key).toString('utf8'),key);
        };
        assert.ok(!chunks.some(n=>['server','signin','backups'].includes(n)));
        for(const [section,title] of [['server','Server settings'],['signin','Sign-in'],['backups','Backups'],['checks','Checks'],['usage','Usage'],['events','Events']]) {
          const before=chunks.length;
          await click(page.getByRole('link',{name:title,exact:true}));
          await page.waitForURL(current+'/'+section);
          await page.getByRole('heading',{name:title,level:1}).waitFor();
          if(section==='server') {
            await page.locator('#lwSave').waitFor();
            for(const e of await page.locator('#logWrites input,#logWrites button').all())seen.add(await e.evaluate(key));
            for(const input of await page.locator('#logWrites input').all()){
              await click(input);
              if(await input.getAttribute('type')==='checkbox')await click(input);
            }
            await page.locator('#lw-LOG_FLUSH_SECONDS').fill('62');
            await click('#lwSave');
            await page.locator('#logWrites [role=status]').filter({hasText:'Saved.'}).waitFor();
            assert.equal(JSON.parse(server.m.get('log_writes_v1')).LOG_FLUSH_SECONDS,62);
            await click('#lwRefresh');
            await click('#lwFlush');
            await page.locator('#logWrites [role=status]').filter({hasText:/Flush complete|No reporting runner/}).waitFor();
            assert.match(server.m.get('admin'),/owner requested Flush now/);
            await click(control('ADMIN_UI'));
            await control('ADMIN_UI').selectOption({label:'new'});
            await click(button('Review default'));
            await click(button('Cancel'));
            await click(page.locator('summary:text-is("Worker")'));
            await change('QUEUE_SHARE_MAX','101');
            await click(button('Review runner settings'));
            await page.getByText(/QUEUE_SHARE_MAX: enter/).waitFor();
            await change('QUEUE_SHARE_MAX','63');
            await review('Review runner settings');
            match('runner-settings:');
            await click(button('Undo'));
            await click(button('Apply change'));
            await page.waitForFunction(()=>document.querySelector('[name=QUEUE_SHARE_MAX]')?.value==='50');
            await click(control('read_file'));
            await change('extras','search');
            await review('Review tools',false);
            await review('Use default tools',false);
            await review('List none');
            match('listed:');
            await click(page.locator('summary:text-is("Runner logs")'));
            await change('LOG_KEEP_REPO','example/logs');
            await review('Review Runner logs');
            match('repos:');
            for(const name of ['cf_quota_saver','cf_quota_saver_percent','cf_quota_alert_percents'])await click(control(name));
            await review('Review quota');
            match('quota-settings:');
            await change('code-spec','example/site:src');
            await review('Review guarded paths');
            match('codeguard:set');
            await review('Reset guarded paths',false);
            await review('Lock code');
            match('codeguard:lock');
            await review('Unlock code');match('codeguard:unlock');
            await click(control('stop-code'));
            await click(control('stop-commands'));
            await review('Review stop scope');
            await review('Resolve pending change');match('repos:resolve');
            await page.reload();
            await change('clear-plan','CLEAR example/audit');
            await review('Clear plan');match('repos:clear');
            await page.reload();
            await review('Rotate audit');match('repos:rotate');
          } else if(section==='signin') {
            await click(control('login-mode'));
            await control('login-mode').selectOption('either');
            await review('Review login mode');
            match('mode:');
            await change('timer-minutes','45');
            await review('Review timer');
            match('timer:');
            await review('Remove timer');match('timer:remove');
            await change('session-length','30');
            await review('Review session length');
            await click(button('Show secret'));
            await click(button('Hide secret'));
            await change('client-extra','a'.repeat(40));
            await click(button('Review client secret'));
            assert.equal(await control('client-extra').inputValue(),'');
            assert.ok(!(await page.content()).includes('a'.repeat(40)));
            await click(button('Apply change'));
            await page.locator('dialog[open]').waitFor({state:'hidden'});
            match('tokens:app_secret');
            await review('Disable user sign-in');match('tokens:user_signin');
            await review('Remove example');match('tokens:user_remove');
          } else if(section==='backups') {
            await change('save-name','sample');
            await review('Save now');
            match('backups:save');
            await change('save-name','prior');
            await review('Save now');
            await review('Review overwrite of prior');
            await review('Refresh list');
            match('backups:refresh');
            for(const part of ['profiles','settings','tokens','connect']) {
              await click(control(part)); await click(control(part));
            }
            await review('Preview latest snapshot');
            await review('Restore latest snapshot');
            match('backups:preview');match('backups:restore');
            for(const label of ['Restore previewed parts','Preview prior','Restore prior','Preview version aaaaaaaa','Restore version aaaaaaaa'])await review(label,false);
            await review('Delete prior');match('backups:delete');
            await click(button('Reload'));
          } else if(section==='checks') {
            await click(button('Refresh checks'));
            await review('Run Fixture',false);
            await review('Run all');
          } else if(section==='usage') {
            await click(control('usage-period'));await control('usage-period').selectOption('custom');
            await change('usage-from','2026-01-01');await change('usage-to','2026-01-07');
            for(const name of ['usage-tests','usage-compare','usage-auto','usage-connection'])await click(control(name));
            await click(button('Load usage'));
            for(const label of ['Download CSV','Download JSON'])await click(button(label));
          } else {
            await click(button('Refresh events'));
            await click(button('2026-W50'));
            await click(button('More events'));
            await change('event-filter','Older');
            await page.getByText(/Older fixture/).waitFor();
            await click(button('Close week'));
            await click(button('Older years'));
            await click(control('event-on'));
            await change('event-repo','example/other');await change('event-branch','main');
            await review('Review archive settings');match('events:config');
            await review('Write pending events');
          }
          // Server explicitly reloads twice, all other sections have one document.
          assert.deepEqual(chunks.slice(before),section==='server'?['server','server','server']:[section]);
          await scan(page);
          assert.ok(!(await page.content()).includes('CANARY_'));
          for(const anchor of await page.locator('main a:not([href="/admin/next/more"])').all()) {
            await anchor.evaluate(a=>a.addEventListener('click',e=>e.preventDefault(),{once:true}));
            await click(anchor);
          }
          await click(page.getByRole('link',{name:'Back to More'}));
          await page.waitForURL(current);
        }
        await page.unroute(morePattern);
      }
      if (classic && id !== 'home' && id !== 'agents') {
        await click(page.locator(`main a[href="${classic}"]`));
        await page.waitForURL(server.base + classic);
        await page.goto(current);
      }
      await page.route('**/admin/logout', r => r.fulfill({status:503,body:'unavailable'}), {times:1});
      await click(button('Session'));
      await click(button('Log out'));
      await page.getByText('Outcome unknown. Check Home before repeating.',{exact:true}).waitFor();
      await click(button('Cancel'));
    }
    // Both clients, using the same real fixture session at every size and scheme.
    const session=async()=> (await context.cookies()).find(c=>c.name==='gm_admin')?.value;
    const initial=await session();
    assert.ok(initial);
    await page.goto(server.base+'/admin/server');
    await page.locator('#uiSwitch').waitFor();
    await scanCanaries(page);
    await page.getByText('Try the new admin page',{exact:true}).click();
    await page.waitForURL(root+'/more/server');
    await page.locator('body > aside a').click();
    await page.waitForURL(server.base+'/admin/classic');
    await page.click('#uiSwitch');
    await page.click('#uiCancel');
    await page.click('nav.tabs a[href="/admin/classic/server"]');
    await page.selectOption('#uiChoice',{label:'new'});
    await page.click('#uiSettings');
    await page.click('#uiApply');
    await page.waitForURL(root+'/more/server');
    await page.locator('body[data-ui=new] [name=ADMIN_UI]').waitFor();
    assert.ok(initial===await session(),'classic switch changed session');
    const redirected=await page.goto(server.base+'/admin');
    assert.equal((await redirected.request().redirectedFrom().response()).status(),302);
    await page.waitForURL(root+'/home');
    await page.locator('.metric strong').first().waitFor();
    assert.equal(await page.locator('.tiles a').first().getAttribute('href'),'/admin/classic');
    assert.equal(await page.locator('a[href="/admin"]').count(),0);
    await scan(page);
    await page.getByText('Back to classic',{exact:true}).click();
    await page.locator('#uiSwitch').waitFor();
    await scanCanaries(page);
    await page.getByText('Try the new admin page',{exact:true}).click();
    await page.getByRole('button',{name:'Make classic the default'}).click();
    await scan(page);
    await page.getByRole('button',{name:'Save default'}).click();
    await page.waitForURL(server.base+'/admin/classic');
    await page.locator('#uiSwitch').waitFor();
    assert.ok(initial===await session(),'new switch changed session');
    assert.equal((await page.goto(server.base+'/admin')).request().redirectedFrom(),null);
    await page.locator('#app').waitFor();
    await scanCanaries(page);
    await page.goto(root + '/home');
    await page.locator('.metric strong >> nth=0').waitFor();
    const admin = JSON.parse(server.m.get('admin'));
    for (const session of admin.sessions) session.exp = Date.now() - 1;
    server.m.set('admin', JSON.stringify(admin));
    await click('button:text-is("Refresh")');
    await page.locator('form').waitFor();
    await scan(page);
    await signIn();
    await page.locator('header button:not(.danger)').waitFor();
    await click('header button:not(.danger)');
    await click('dialog button:text-is("Log out")');
    await page.locator('form').waitFor();
    await signIn();
    await click('header button:not(.danger)');
    await click('dialog button:text-is("Log out everywhere")');
    await page.locator('form').waitFor();
    const afterLogout = await page.request.get(server.base + '/admin/next-data/quota');
    assert.equal(afterLogout.status(),401);
    const missed = [...seen].filter(k => !clicked.has(k));
    console.log({inventory:[...seen],clicked:[...clicked],missed});
    report.push({width,height,colorScheme,loginBytes,shellBytes,firstViewApiCalls,firstViewGithubCalls:github,inventory:[...seen],clicked:[...clicked],missed});
    assert.deepEqual(missed, []);
    assert.deepEqual(errors, []);
    assert.equal(server.crashes.length, 0);
  } catch (error) {
    report.push({width,height,colorScheme,failure:error.name,inventory:[...seen],clicked:[...clicked]});
    throw error;
  } finally {
    await writeFile(join(out,'report.json'),JSON.stringify(report,null,2));
    await context.close();
    server.close();
  }
}
const browser = await chromium.launch();
try {
  for (const [w,h] of sizes) for (const mode of ['light','dark']) await exercise(browser,w,h,mode);
} finally {
  await browser.close();
}
