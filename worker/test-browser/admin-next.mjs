import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startAdmin, CANARY } from './click-all-server.mjs';
import { routes } from '../admin-ui/src/core/router.js';

const sizes = [[320,640],[390,844],[768,1024],[1024,1366],[1366,768],[1920,1080],[2560,1440]];
const controls = 'button,a[href],input,select,textarea,[tabindex="0"]';
async function scan(page) {
  const snapshot = await page.evaluate(() => [document.documentElement.outerHTML, location.href,
    JSON.stringify(localStorage), JSON.stringify(sessionStorage)].join('\n'));
  for (const value of Object.values(CANARY)) assert.ok(!snapshot.includes(value), 'canary exposed');
  const problems = await page.evaluate(() => {
    const errors = [];
    if (document.documentElement.scrollWidth > innerWidth) errors.push('horizontal overflow');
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
  const page = await browser.newPage({ viewport: {width,height}, colorScheme });
  page.setDefaultTimeout(8000);
  const errors = [], seen = new Set(), clicked = new Set();
  const key = el => el.getAttribute('href') || el.name || el.textContent.trim();
  const inventory = async () => {
    for (const el of await page.locator(controls).all()) if (await el.isVisible()) seen.add(await el.evaluate(key));
  };
  const click = async selector => {
    const el = page.locator(selector);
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
    }
  }
  let api = 0;
  page.on('pageerror', e => errors.push(e.name));
  page.on('request', req => {
    if (/^\/admin\/(api|next-data)\//.test(new URL(req.url()).pathname)) api++;
  });
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', e => console.error('CSP:', e.violatedDirective));
  });
  page.on('console', msg => { if (msg.text().includes('CSP:') || msg.text().includes('CANARY')) errors.push('console'); });
  try {
    const root = server.base + '/admin/next';
    const login = await page.goto(root);
    const loginBytes = (await login.body()).length;
    assert.ok(loginBytes <= 4000);
    await inventory();
    await tabWalk();
    await themes();
    assert.equal(api, 0);
    for (const name of ['passcode','password']) {
      await click(`[name=${name}]`);
      await page.locator(`[name=${name}]`).fill(server[name]);
    }
    const before = server.outbound.length;
    const shell = page.waitForResponse(r => r.url() === root && r.request().isNavigationRequest());
    await click('form button');
    const shellBytes = (await (await shell).body()).length;
    await page.locator('.card button:enabled:not([role])').waitFor();
    const github = server.outbound.slice(before).filter(line => /github\.com/i.test(line)).length;
    console.log({width,height,colorScheme,loginBytes,shellBytes,api,github});
    assert.ok(shellBytes <= 3000 && api > 0 && api <= 3);
    assert.equal(github, 0);
    await scan(page);
    for (const [id, label, classic] of routes()) {
      const path = `/admin/next/${id}`;
      await click(`nav a[href="${path}"]`);
      await page.waitForURL(root + '/' + id);
      assert.equal(await page.locator('h1').textContent(), label);
      if (id === 'home') await page.locator('.card button:enabled:not([role])').waitFor();
      await inventory();
      await tabWalk();
      await themes();
      await click('header button');
      await inventory();
      await scan(page);
      for (const selector of ['dialog a','dialog button']) {
        await page.keyboard.press('Tab');
        assert.ok(await page.locator(selector).evaluate(el => el === document.activeElement));
      }
      await page.keyboard.press('Escape');
      await page.locator('dialog').waitFor({state:'hidden'});
      assert.ok(await page.locator('header button').evaluate(el => el === document.activeElement));
      await click('header button');
      await click('dialog button');
      if (id === 'home') {
        await click('[role=switch]');
        assert.equal(await page.locator('[role=switch]').getAttribute('aria-checked'), 'false');
        await click('[role=switch]');
        await page.route('**/admin/api/status', r => r.fulfill({status:503,body:'unavailable'}), {times:1});
        await click('.card button:not([role])');
        await page.getByText('Retry', {exact:true}).waitFor();
        await inventory();
        await scan(page);
        await click('.card button:not([role])');
        await page.locator('.metric').first().waitFor();
        await scan(page);
      }
      await click('header button');
      await click('dialog a');
      await page.waitForURL(server.base + '/admin#stop');
      await page.locator('#stop').waitFor({state:'attached'});
      await page.goto(root + '/' + id);
      await click('main a');
      await page.waitForURL(server.base + classic);
      await page.goto(root + '/' + id);
    }
    const missed = [...seen].filter(k => !clicked.has(k));
    console.log({inventory:[...seen],clicked:[...clicked],missed});
    assert.deepEqual(missed, []);
    assert.deepEqual(errors, []);
    assert.equal(server.crashes.length, 0);
  } finally {
    await page.close();
    server.close();
  }
}
const browser = await chromium.launch();
try {
  for (const [w,h] of sizes) for (const mode of ['light','dark']) await exercise(browser,w,h,mode);
} finally {
  await browser.close();
}
