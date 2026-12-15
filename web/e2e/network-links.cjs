// Run after npm run build. Both HTTPS origins are local fixtures. No wallet,
// live website, chain, system clipboard, or dev server is used.
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const path = require('node:path');
const site = 'https://flick.conqueror.dev';
const onyx = 'https://flick-onyx.conqueror.dev';
const realmPath = 'gno.land/r/demo/flick';
const seed = '01'.repeat(32);
const fragment = '#7.' + seed;
const dist = path.resolve(__dirname, '../dist');

async function run() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined });
  try {
    const ctx = await browser.newContext({ serviceWorkers: 'block' });
    const unexpected = [];
    await ctx.route('**/*', route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.href.includes(seed) || req.postData()?.includes(seed)) throw Error('claim data left the browser');
      if (![site, onyx].includes(url.origin) || req.method() !== 'GET') {
        unexpected.push(url.origin);
        return route.abort();
      }
      if (url.pathname === '/config.json') {
        const main = url.origin === site;
        return route.fulfill({ json: {
          network: main ? 'mainnet' : 'onyx', chainId: main ? 'gnoland-1' : 'onyx-1',
          realmPath, rpcUrl: 'http://127.0.0.1:26657', serverUrl: 'http://127.0.0.1:8787',
          gnowebUrl: 'http://127.0.0.1:8888',
        } });
      }
      const file = req.isNavigationRequest() ? 'index.html' : url.pathname.slice(1);
      return route.fulfill({ path: path.join(dist, file) });
    });
    await ctx.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.copied = text; } } });
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    for (const [old, target] of [
      ['/pay?ref=abc&note=tea%20%26%20cake', '/pay?ref=abc&note=tea%20%26%20cake'],
      ['/confirm?i=abc', '/confirm#i=abc'],
      ['/link#rebind=invalid', '/link#rebind=invalid'],
    ]) {
      await page.goto(site + old);
      await page.waitForURL(onyx + target);
      await page.locator('main .net-onyx').waitFor();
    }
    await page.goto(site + '/mainnet/pay');
    await page.locator('main .net-mainnet').waitFor();
    assert.equal(await page.locator('h1').innerText(), 'This payment link is not valid');
    await page.goto(onyx + '/mainnet/pay');
    await page.locator('main .page-404').waitFor();

    await page.goto(site + '/mine');
    await page.locator('main .net-mainnet').waitFor();
    await page.evaluate(record => {
      localStorage.setItem('flick.links.v1', JSON.stringify([record]));
      sessionStorage.setItem('flick.claim.7', JSON.stringify({ seedHex: record.seedHex }));
    }, { chainId: 'onyx-1', realmPath, id: 7, seedHex: seed, pubKeyHex: 'ab'.repeat(32),
      amount: '1000000', fee: '30000', sender: 'example', memo: '', created: Date.now() });
    await page.reload();
    const saved = page.locator('details').filter({ hasText: 'Onyx testnet links' });
    await saved.locator('summary').click();
    await saved.getByText('Copy link', { exact: true }).click();
    assert.equal(await page.evaluate(() => window.copied), onyx + '/c' + fragment);
    assert.equal(await saved.getByText('Cancel', { exact: true }).count(), 0);
    await page.goto(site + '/mainnet/c');
    await page.locator('.page-claim input').waitFor();
    await page.evaluate(() => history.replaceState({ flickClaimId: 7 }, '', location.href));
    await page.reload();
    await page.locator('.page-claim input').waitFor();
    assert.deepEqual(unexpected, []);

    // Block all claim lookups. Only routing and tab-local storage are under test.
    const direct = await ctx.newPage();
    await direct.goto(site + '/c' + fragment);
    await direct.waitForURL(onyx + '/c');
    await direct.locator('main .net-onyx').waitFor();
    assert.equal(await direct.evaluate(() => JSON.parse(sessionStorage.getItem('flick.claim.7')).seedHex), seed);
    await direct.close();
    await page.locator('.page-claim input').fill(site + '/c' + fragment);
    await page.locator('.page-claim button[type=submit]').click();
    await page.waitForURL(onyx + '/c');
    await page.locator('main .net-onyx').waitFor();
    assert.equal(await page.evaluate(() => JSON.parse(sessionStorage.getItem('flick.claim.7')).seedHex), seed);
    await page.goto(site + '/mainnet/c' + fragment);
    await page.waitForURL(site + '/mainnet/c');
    await page.locator('main .net-mainnet').waitFor();
    assert.equal(await page.evaluate(() => JSON.parse(sessionStorage.getItem('flick.claim.gnoland-1.7')).seedHex), seed);
    assert.deepEqual(errors, []);
    console.log('PASS old and mainnet routes, saved Onyx links, pasted claims and session isolation');
  } finally {
    await browser.close();
  }
}
run().catch(e => { console.error(e); process.exitCode = 1; });
