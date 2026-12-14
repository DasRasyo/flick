// Mocked end-to-end test of the main flows (claim, send, mine/cancel, confirm, pay).
// Chain RPC and server responses are intercepted; Adena is replaced by the DEV-only
// window.__FLICK_TEST_WALLET__ hook, so this must run against `npm run dev`.
// Usage: npm run dev & npm run e2e   (CHROME_PATH=/path/to/chrome if Playwright has no browser)

const { chromium } = require('playwright-core');
const exe = process.env.CHROME_PATH || undefined; // e.g. a Chrome for Testing binary
const BASE_URL = process.env.FLICK_URL || 'http://127.0.0.1:5173';
const BASE = BASE_URL;
// The URLs the page talks to (from the config.json the dev server serves); mocks are routed there.
// Override with FLICK_RPC / FLICK_SERVER when the served config differs from public/config.json.
const SITE_CFG = require('../public/config.json');
const REALM = process.env.FLICK_REALM || SITE_CFG.realmPath || 'gno.land/r/test/flick';
const RPC = (process.env.FLICK_RPC || SITE_CFG.rpcUrl || 'http://127.0.0.1:26657').replace(/\/+$/, '');
const SERVER = (process.env.FLICK_SERVER || SITE_CFG.serverUrl || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const SEED = '01'.repeat(32);
const PUB = '8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c';
const TO = 'g1z2plytve3346nrmxpp3sstwy3a64zqfgm3sjsg';
const SENDER = 'g1jg8mtutu9khhfwc4nxmuhcpftf0pajdhfvsqf5';
const now = Math.floor(Date.now() / 1000);
const goq = (s) => '(' + JSON.stringify(s) + ' string)'; // JSON quoting is valid Go quoting for ASCII
const b64 = (s) => Buffer.from(s).toString('base64');
let failures = 0;
const ok = (c, msg) => { console.log((c ? 'PASS ' : 'FAIL ') + msg); if (!c) failures++; };

function rpcHandler(answers, log, gasPrice = '1ugnot') {
  return async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type' } });
    const body = JSON.parse(req.postData() || '{}');
    if (body.method === 'tx') return route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, json: { id: body.id, error: { message: 'No fixture for this transaction' } } });
    if (body.method !== 'abci_query') return route.continue();
    if (body.params.path === 'auth/gasprice') {
      return route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { response: { ResponseBase: { Error: null, Data: b64(JSON.stringify({ gas: '1000', price: typeof gasPrice === 'function' ? gasPrice() : gasPrice })), Log: '' } } } }) });
    }
    const expr = Buffer.from(body.params.data, 'base64').toString().slice(REALM.length + 1);
    log.push(expr);
    for (const [re, val] of answers) {
      if (re.test(expr)) {
        const v = typeof val === 'function' ? val(expr) : val;
        if (v === undefined) break;
        return route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { response: { ResponseBase: { Error: null, Data: b64(v), Log: '' } } } }) });
      }
    }
    return route.continue();
  };
}

const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const mobileCtx = (b) => b.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: MOBILE_UA });
// Records Web Share calls instead of opening the OS share sheet.
const shareStub = `window.__shared = []; navigator.share = async (d) => { window.__shared.push(d); };`;
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'content-type': 'application/json' };

const wallet = (delayMs = 0) => `
  window.__calls = [];
  window.__FLICK_TEST_WALLET__ = {
    AddEstablish: async () => ({ code: 0, status: 'success', type: 'CONNECTION_SUCCESS' }),
    GetAccount: async () => ({ code: 0, status: 'success', type: 'GET_ACCOUNT', data: { address: '${SENDER}', coins: '100000000ugnot', chainId: 'dev' } }),
    GetNetwork: async () => ({ code: 0, status: 'success', type: 'GET_NETWORK', data: { chainId: 'dev' } }),
    DoContract: async (tx) => { window.__calls.push(tx); const m = tx.messages[0].value;
      if (${delayMs}) await new Promise((r) => setTimeout(r, ${delayMs}));
      if (m.func === 'CreateLink') return { code: 0, status: 'success', type: 'TRANSACTION_SUCCESS', data: { hash: 'SGFzaA==', height: '10', deliverTx: { ResponseBase: { Data: btoa('(9 int64)\\n\\n'), Events: [] } } } };
      const event = (type, fields) => ({ code: 0, status: 'success', type: 'TRANSACTION_SUCCESS',
        data: { hash: 'SGFzaDI=', height: '11', deliverTx: { ResponseBase: { Error: null,
          Events: [{ type, pkg_path: m.pkg_path, attrs: Object.entries(fields).map(([key, value]) => ({ key, value })) }] } } } });
      if (m.func === 'Cancel') return event('Cancelled', { id: m.args[0], sender: m.caller });
      if (m.func === 'Rebind') return event('Rebound', { handle: m.args[0], address: m.args[1] });
      if (m.func === 'ClaimLink') return event('Claimed', { id: m.args[0], to: m.args[1], amount: '2500000', relayer: m.caller });
      if (m.func === 'Pay' && m.send === '100ugnot') return { code: 4001, status: 'failure', type: 'TRANSACTION_FAILED', data: { error: {}, log: 'VM panic: amount below minimum: 100000ugnot\\nStacktrace:' } };
      return { code: 0, status: 'success', type: 'TRANSACTION_SUCCESS', data: { hash: 'SGFzaDI=', height: '11' } }; },
  };`;

// Wait for the current simulation to finish before submitting.
async function ready(page) {
  await page.waitForSelector('.bd-total:has-text("GNOT")', { timeout: 5000 });
}

// Hold the provider's last account read, after the form's own checks.
async function delayAccount(page, click) {
  if (!click.includes('Change receiving')) await ready(page);
  await page.evaluate(() => {
    const wallet = window.__FLICK_TEST_WALLET__;
    const read = wallet.GetAccount;
    delete window.finishRead;
    wallet.GetAccount = () => new Promise(resolve => {
      wallet.GetAccount = read;
      window.finishRead = () => resolve(read());
    });
  });
  await page.click(click);
  await page.waitForFunction(() => !!window.finishRead, null, { timeout: 5000 });
}

const CONFIG = JSON.stringify({ admin: SENDER, paused: false, pkgPath: REALM, appURL: '', maxAmount: 500000000, minAmount: 100000, minFee: 30000, defaultExpiryHours: 168, maxExpiryHours: 720 });

(async () => {
  const b = await chromium.launch({ executablePath: exe });
  const newContext = b.newContext.bind(b);
  b.newContext = async (o = {}) => {
    const ctx = await newContext({ locale: 'en-US', ...o });
    await ctx.route(`${SERVER}/api/settlement/*`, r => r.fulfill({
      headers: { 'access-control-allow-origin': '*' },
      json: { chainId: SITE_CFG.chainId, realm: REALM, id: r.request().url().split('/').pop(), settlement: null },
    }));
    await ctx.route(`${SERVER}/api/estimate`, async r => {
      const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type' };
      if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers });
      const { func, args } = r.request().postDataJSON();
      return r.fulfill({ headers, json: { chainId: SITE_CFG.chainId, realm: REALM,
        fee: func === 'SendToHandle' ? '13721' : func === 'Cancel' ? '10870' : '11058',
        deposit: func === 'Cancel' ? '0' : func === 'SendToHandle' ? '737500' : '482200',
        refund: func === 'Cancel' ? '261900' : '0' } });
    });
    ctx.on('page', page => page.on('pageerror', e => { failures++; console.error('[pageerror]', e.message); }));
    return ctx;
  };

  // The three home actions follow the configured deployment. The header stays opaque after scrolling.
  {
    const ctx = await b.newContext({ colorScheme: 'dark' });
    const p = await ctx.newPage();
    await p.route('**/config.json', r => r.fulfill({ json: { ...SITE_CFG,
      discordInviteUrl: 'https://discord.com/invite/flick', telegramBotUrl: 'https://t.me/FlickTestBot' } }));
    await p.route(`${RPC}/**`, rpcHandler([], []));
    await p.goto(BASE);
    await p.waitForSelector('.way-link a', { timeout: 5000 });
    ok(await p.getAttribute('.way-link a', 'href') === '/send' &&
      await p.getAttribute('.way-chat a', 'href') === 'https://discord.com/invite/flick' &&
      await p.getAttribute('.way-plane a', 'href') === 'https://t.me/FlickTestBot?startgroup=flick', 'home card actions');
    for (const area of ['.way-plane', '.cta-final']) {
      const access = await p.locator(area + ' .telegram-access').innerText({ timeout: 3000 });
      ok(access.includes('No admin rights needed') && access.includes('Telegram sends group messages') &&
        access.includes('does not store them'), 'Telegram access notice ' + area);
    }
    ok(await p.evaluate(() => document.documentElement.dataset.theme === 'dark'), 'system theme on first visit');
    await p.selectOption('.theme', 'light');
    await p.reload();
    await p.waitForSelector('.theme');
    ok(await p.inputValue('.theme') === 'light', 'theme choice survives reload');
    for (const width of [320, 1280]) {
      await p.setViewportSize({ width, height: 600 });
      for (const mode of ['dark', 'light']) {
        await p.selectOption('.theme', mode);
        await p.evaluate(() => window.scrollTo({ top: 350, behavior: 'instant' }));
        ok(await p.evaluate(mode => {
          const el = document.querySelector('.site-header');
          return document.documentElement.dataset.theme === mode && window.scrollY > 0 &&
            el.getBoundingClientRect().top === 0 && /^rgb\(/.test(getComputedStyle(el).backgroundColor) &&
            document.documentElement.scrollWidth <= innerWidth;
        }, mode), `opaque sticky header, no overflow at ${width}px in ${mode}`);
      }
    }
    await p.selectOption('.theme', 'system');
    await p.emulateMedia({ colorScheme: 'light' });
    await p.waitForSelector('html[data-theme="light"]', { timeout: 3000 });
    await ctx.close();
  }

  // Live costs rise between review and submission. Never send a secret or open Adena early.
  {
    const ctx = await b.newContext();
    await ctx.addInitScript(wallet());
    const p = await ctx.newPage();
    await p.route(`${RPC}/**`, rpcHandler([[/^Config/, goq(CONFIG)]], []));
    const inputs = [];
    let deposit = '30000';
    await p.route(`${SERVER}/api/estimate`, r => {
      const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type' };
      if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers });
      inputs.push(r.request().postDataJSON());
      return r.fulfill({ headers, status: deposit ? 200 : 503,
        json: { chainId: SITE_CFG.chainId, realm: REALM, fee: '11058', deposit, refund: '0' } });
    });
    await p.goto(`${BASE}/send`);
    await p.waitForSelector('text=Connected');
    await p.fill('.input-amount', '5');
    await p.fill('textarea', 'Happy Birthday!! 🎂');
    await ready(p);
    deposit = '482200';
    await p.click('button:has-text("Create link")');
    await p.waitForSelector('.bd-total:has-text("5.523258")', { timeout: 4000 });
    ok(await p.evaluate(() => !window.__calls.length), 'a higher deposit requires a new decision');
    deposit = '';
    await p.click('button:has-text("Create link")');
    await p.waitForSelector('text=Live costs unavailable', { timeout: 4000 });
    ok(!await p.isVisible('.bd-total:has-text("GNOT")') && await p.evaluate(() => !window.__calls.length),
      'failed simulation clears total without opening wallet');
    deposit = '482200';
    await p.click('.cost-preview button');
    await ready(p);
    await p.click('button:has-text("Create link")');
    await p.waitForSelector('text=Your Flick is ready', { timeout: 5000 });
    const msg = await p.evaluate(() => window.__calls[0].messages[0].value);
    const seed = (await p.inputValue('.link-input')).split('.').pop();
    ok(msg.args[3] === 'Happy Birthday!! 🎂' && inputs.at(-1).args.join() === msg.args.join()
      && !JSON.stringify(inputs).includes(seed), 'same public key and UTF-8 note in simulation and wallet, no seed');
    await ctx.close();
  }
  // A delayed cancel receipt should need a single signature, even with a stale list.
  {
    const ctx = await b.newContext();
    await ctx.addInitScript(wallet());
    const p = await ctx.newPage();
    const row = { id: 2, kind: 'link', sender: SENDER, amount: 10000000, fee: 30000,
      created: now - 30, expires: now + 3600, expired: false, key: PUB, memo: '' };
    const rpc = rpcHandler([[/^EnvelopesBy/, goq(JSON.stringify([row]))]], []);
    let received = false;
    let reads = 0;
    await p.route(`${RPC}/**`, r => {
      if (r.request().method() !== 'POST' || r.request().postDataJSON().method !== 'tx') return rpc(r);
      reads++;
      if (!received) return rpc(r);
      const event = { type: 'Cancelled', pkg_path: REALM, attrs: [{ key: 'sender', value: SENDER }, { key: 'id', value: '2' }] };
      return r.fulfill({ headers: { 'access-control-allow-origin': '*' }, json: { result: {
        height: '10', hash: r.request().postDataJSON().params.hash, tx_result: { ResponseBase: { Error: null, Events: [event] } } } } });
    });
    await p.goto(`${BASE}/mine`);
    await p.click('button:has-text("Connect Adena")');
    await p.click('button:text-is("Cancel")');
    await p.waitForSelector('.cost-preview:has-text("0.2619")');
    await p.evaluate(() => {
      window.__FLICK_TEST_WALLET__.DoContract = async tx => {
        window.__calls.push(tx);
        return { code: 0, status: 'success', data: { hash: 'SGFzaDI=' } };
      };
    });
    await p.click('button:has-text("Yes, cancel and refund 10.03 GNOT")');
    await p.waitForSelector('.status-warn button:text-is("Check status")', { timeout: 10000 });
    ok(reads === 4 && !await p.isVisible('button:text-is("Cancel")'), 'uncertain cancellation offers read-only retry');
    received = true;
    await p.click('.status-warn button:text-is("Check status")');
    await p.waitForSelector('.status-success:has-text("Cancelled")', { timeout: 5000 });
    ok(await p.evaluate(() => window.__calls.length === 1) && !await p.locator('.env-list .env').count(),
      'late matching receipt wins over stale list with one wallet call');
    await ctx.close();
  }

  // ---- receipt recovery
  // A payment can commit even if the wallet never returns its response.
  for (const mode of ['open', 'fixed', 'shared', 'timeout', 'rejected', 'account']) {
    const ctx = await b.newContext();
    await ctx.addInitScript(wallet());
    const p = await ctx.newPage();
    let stage = 'before';
    let lookups = 0;
    const rpc = rpcHandler([
      [/^Config\(\)$/, goq(CONFIG)],
      [/^PayStatus/, () => goq(stage === 'before' ? '' : JSON.stringify({
        total: mode === 'shared' ? 4000000 : 2500000, count: mode === 'shared' ? 2 : 1,
        lastPayer: mode === 'shared' ? TO : SENDER, lastAt: now,
      }))],
    ], []);
    await p.route(`${RPC}/**`, r => {
      if (r.request().method() !== 'POST' || r.request().postDataJSON().method !== 'tx') return rpc(r);
      lookups++;
      const fields = { to: TO, payer: SENDER, ref: stage === 'confirmed' ? mode : 'different', amount: '2500000' };
      const ev = { pkg_path: REALM, type: 'Paid', attrs: Object.entries(fields).map(([key, value]) => ({ key, value })) };
      return r.fulfill({ status: 200, headers: cors, json: { result: { tx_result: { ResponseBase: { Events: [ev] } } } } });
    });
    await p.goto(`${BASE}/pay?to=${TO}&ref=${mode}${mode === 'fixed' ? '&amount=2.5' : ''}`);
    await p.waitForSelector('text=Connected');
    if (mode !== 'fixed') await p.fill('.input-amount', '2.5');
    await p.evaluate(mode => {
      const w = window.__FLICK_TEST_WALLET__;
      if (mode === 'account') {
        w.GetAccount = async () => ({ code: 1, type: 'READ_FAILED', message: 'account unavailable' });
        return;
      }
      w.DoContract = async tx => {
        window.__calls.push(tx);
        if (mode === 'rejected') return { code: 1, status: 'failure', type: 'TRANSACTION_REJECTED' };
        if (mode === 'shared') return { code: 0, data: { hash: 'ab'.repeat(32) } };
        if (mode === 'timeout') return { code: 4001, status: 'failure', type: 'TRANSACTION_FAILED', message: 'Network timeout' };
        if (mode === 'fixed') return undefined;
        throw new Error('wallet reply lost');
      };
    }, mode);
    const submit = p.locator('.page-pay button.btn-primary:has-text("Pay")');
    await ready(p);
    await submit.click();
    if (mode === 'rejected' || mode === 'account') {
      await p.waitForSelector('.page-pay .status-error', { timeout: 4000 });
      ok(await submit.isEnabled() && await p.evaluate(() => window.__calls.length) === (mode === 'account' ? 0 : 1),
        '/pay: form remains usable after ' + mode);
    } else {
      await p.waitForFunction(() => window.__calls.length === 1);
      if (mode === 'shared') stage = 'concurrent';
      const pending = await p.waitForSelector('text=Payment not yet verified', { timeout: 5800 }).then(() => true, () => false);
      ok(pending && !await submit.count() && await p.isVisible('.tx-line') === (mode === 'shared'),
        '/pay: uncertain ' + mode + ' payment switches to read-only status');
      stage = 'confirmed';
      if (pending) await p.click('button:text-is("Check payment status")');
      const confirmed = await p.waitForSelector('text=Payment sent', { timeout: 3000 }).then(() => true, () => false);
      ok(confirmed && await p.evaluate(() => window.__calls.length === 1) && (mode !== 'shared' || lookups >= 2),
        '/pay: ' + mode + ' payment verified with one approval');
    }
    await ctx.close();
  }
  // ---- end receipt recovery

  // Back and Forward across two scrubbed /c entries must show the right envelope.
  {
    const ctx = await b.newContext();
    const p = await ctx.newPage();
    await p.route(`${RPC}/**`, rpcHandler([[/^EnvelopeOf\([78]\)/, expr => {
      const id = expr.includes('(7)') ? 7 : 8;
      return goq(JSON.stringify({ id, kind: 'link', sender: SENDER, amount: id * 1000000, fee: 30000,
        created: now, expires: now + 86400, key: PUB, memo: 'Flick number ' + id }));
    }]], []));
    await p.goto(`${BASE}/c#7.${SEED}`);
    await p.waitForSelector('text=Flick number 7', { timeout: 5000 });
    await p.evaluate(seed => { location.hash = '8.' + seed; }, SEED);
    await p.waitForSelector('text=Flick number 8', { timeout: 5000 });
    await p.evaluate(() => history.back());
    await p.waitForSelector('text=Flick number 7', { timeout: 5000 });
    ok(p.url() === BASE + '/c' && await p.evaluate(() => Object.keys(history.state).join() === 'flickClaimId' && history.state.flickClaimId === 7),
      '/c: Back restores the original link with only the public ID in history');
    await p.evaluate(() => sessionStorage.setItem('flick.claim.123', '{'));
    await p.reload();
    await p.waitForSelector('text=Flick number 7', { timeout: 5000 });
    ok(await p.isVisible('button:has-text("Claim 7 GNOT")'), '/c: reload skips an unrelated malformed record');
    await p.evaluate(() => history.forward());
    await p.waitForSelector('text=Flick number 8', { timeout: 5000 });
    ok(await p.isVisible('button:has-text("Claim 8 GNOT")'), '/c: Forward restores the second link');
    await ctx.close();
  }

  // Form edits during the final account read must not open a stale approval.
  {
    const ctx = await b.newContext();
    await ctx.addInitScript(wallet());
    const p = await ctx.newPage();
    await p.route(`${RPC}/**`, rpcHandler([
      [/^Config\(\)$/, goq(CONFIG)], [/^PayStatus/, goq('')],
      [/^BindingOf/, goq(JSON.stringify({ address: SENDER, boundAt: now, probation: true }))],
    ], []));
    await p.goto(`${BASE}/send`);
    await p.waitForSelector('text=Connected');
    await p.fill('.input-amount', '2');
    await p.waitForSelector('.bd-total:has-text("GNOT")');
    await delayAccount(p, 'button:has-text("Create link")');
    await p.fill('textarea', 'Updated memo');
    await p.evaluate(() => window.finishRead());
    await p.waitForSelector('text=The details changed.', { timeout: 5000 });
    ok(await p.evaluate(() => !window.__calls.length && !localStorage.getItem('flick.links.v1')),
      '/send: editing the memo stops approval without saving an empty record');

    await delayAccount(p, 'button:has-text("Create link")');
    await p.evaluate(() => Object.defineProperty(window, 'sessionStorage', { get() { throw new Error('storage unavailable'); } }));
    await p.click('.wallet-panel button:has-text("Disconnect")');
    await p.evaluate(() => window.finishRead());
    await p.waitForSelector('text=Connect Adena first.', { timeout: 5000 });
    ok(await p.evaluate(() => !window.__calls.length), '/send: disconnect during the account read stops the popup');
    await p.click('a.nav-link:has-text("Request")');
    await p.waitForSelector('.page-request');
    await p.click('a.nav-link:has-text("Send")');
    await p.waitForSelector('text=Wallet not connected');
    await p.waitForTimeout(250);
    ok(!await p.isVisible('button:has-text("Disconnect")'), '/send: disconnect survives navigation without session storage');

    await p.goto(`${BASE}/pay?to=${TO}&ref=edited`);
    await p.waitForSelector('text=Connected');
    await p.fill('.input-amount', '2');
    await delayAccount(p, 'button:text-is("Pay")');
    await p.fill('.input-amount', '4');
    await p.evaluate(() => window.finishRead());
    await p.waitForSelector('text=The details changed before approval.', { timeout: 5000 });
    ok(await p.evaluate(() => !window.__calls.length), '/pay: edited amount stops the stale approval');

    await p.goto(`${BASE}/link#rebind=discord:42`);
    await p.waitForSelector('text=Connected');
    await p.fill('input[placeholder="g1…"]', TO);
    await p.check('.confirm-addr input');
    await delayAccount(p, 'button:text-is("Change receiving address")');
    await p.uncheck('.confirm-addr input');
    await p.evaluate(() => window.finishRead());
    await p.waitForSelector('text=The details changed before approval.', { timeout: 5000 });
    ok(await p.evaluate(() => !window.__calls.length), '/link: unchecking consent stops the pending wallet request');
    await p.check('.confirm-addr input');
    await p.click('button:text-is("Change receiving address")');
    await p.waitForSelector('text=Receiving address changed', { timeout: 5000 });
    ok(await p.evaluate(() => window.__calls.length === 1 && window.__calls[0].messages[0].value.func === 'Rebind'),
      '/link: reviewing the address again opens exactly one wallet request');
    await p.goto('about:blank');
    await p.goto(`${BASE}/link#rebind=discord:42`);
    await p.waitForSelector('text=Connected');
    await p.fill('input[placeholder="g1…"]', TO);
    await p.check('.confirm-addr input');
    await p.evaluate(() => {
      window.__FLICK_TEST_WALLET__.DoContract = async () => ({
        code: 0, status: 'success', type: 'TRANSACTION_SUCCESS', data: { hash: 'SGFzaDI=' },
      });
    });
    await p.route(`${RPC}/**`, route => route.request().method() === 'POST' &&
      route.request().postDataJSON()?.method === 'tx' ? route.abort() : route.fallback());
    await p.click('button:text-is("Change receiving address")');
    await p.waitForSelector('text=Check the transaction in your wallet.', { timeout: 5000 });
    ok(!await p.isVisible('text=Receiving address changed'), '/link: no success for hash only and unchanged binding');
    await ctx.close();
  }

  // Two missing price reads followed by a fresh price immediately before signing.
  {
    const ctx = await b.newContext();
    await ctx.addInitScript(wallet());
    const p = await ctx.newPage();
    let reads = 0;
    await p.route(`${RPC}/**`, rpcHandler([[/^Config\(\)$/, goq(CONFIG)]], [], () => ++reads <= 2 ? '' : '3ugnot'));
    await p.goto(`${BASE}/send`);
    await p.waitForSelector('text=Connected');
    await p.fill('.input-amount', '2');
    await p.waitForSelector('.bd-total:has-text("GNOT")');
    await ready(p);
    await p.click('button:has-text("Create link")');
    await p.waitForSelector('text=The details changed.', { timeout: 5000 });
    ok(await p.evaluate(() => !window.__calls.length) && (await p.textContent('.breakdown')).includes('0.05625'),
      '/send: a late price change updates the quote before signing');
    await ready(p);
    await p.click('button:has-text("Create link")');
    await p.waitForSelector('text=Your Flick is ready', { timeout: 5000 });
    ok(await p.evaluate(() => window.__calls.length === 1 && window.__calls[0].gasFee === 75000 &&
      window.__calls[0].messages[0].value.send === '2056250ugnot'), '/send: one approval at the updated gas and relay fees');
    await ctx.close();
  }

  // A delayed link receipt or a lost wallet reply must never require another signature.
  for (const lost of [false, true]) {
    const ctx = await b.newContext();
    await ctx.addInitScript(wallet());
    const p = await ctx.newPage();
    let visible = null;
    await p.route(`${RPC}/**`, rpcHandler([
      [/^Config/, goq(CONFIG)], [/^EnvelopesBy/, () => goq(JSON.stringify(visible ? [visible] : []))],
    ], []));
    await p.goto(`${BASE}/send`);
    await p.waitForSelector('text=Connected');
    await p.fill('.input-amount', '2');
    await p.waitForSelector('.bd-total:has-text("GNOT")');
    await p.evaluate(lost => {
      window.__FLICK_TEST_WALLET__.DoContract = async tx => {
        window.__calls.push(tx);
        if (lost) throw Error('response lost');
        return { code: 0, status: 'success', data: { hash: 'SGFzaA==', deliverTx: { events: [null] } } };
      };
    }, lost);
    await ready(p);
    await p.click('button:has-text("Create link")');
    await p.waitForSelector('button:text-is("Check link status")', { timeout: 25000 });
    ok(!await p.isVisible('button:has-text("Create link")') &&
      await p.isVisible('.tx-line:has-text("SGFzaA==")') === !lost, `/send: read-only recovery, lost reply = ${lost}`);
    const key = await p.evaluate(() => window.__calls[0].messages[0].value.args[0]);
    visible = { id: 19, kind: 'link', sender: SENDER, amount: 2000000, fee: 30000,
      created: now, expires: now + 86400, key, memo: '' };
    await p.click('button:text-is("Check link status")');
    await p.waitForSelector('text=Your Flick is ready', { timeout: 5000 });
    ok((await p.inputValue('.link-input')).includes('/c#19.') &&
      await p.evaluate(() => window.__calls.length === 1 && JSON.parse(localStorage.getItem('flick.links.v1'))[0].id === 19),
      `/send: recovered the original link after one approval, lost reply = ${lost}`);
    await ctx.close();
  }

  // ---- claim
  {
    const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage();
    const log = [];
    let relayBody = null, relayHeaders = null;
    const env = { id: 7, kind: 'link', sender: SENDER, amount: 2500000, fee: 30000, created: now - 100, expires: now + 3 * 86400, expired: false, key: PUB, memo: 'Thanks <b>friend</b> 🎉' };
    await p.route(`${RPC}/**`, rpcHandler([
      [/^EnvelopeOf\(7\)$/, () => (relayBody ? goq('') : goq(JSON.stringify(env)))],
      [/^ClaimMessage/, () => goq(`flick-claim:dev:${REALM}:7:${PUB}:${TO}`)],
    ], log));
    await p.route(`${SERVER}/relay/claim`, async (r) => {
      if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type' } });
      relayBody = JSON.parse(r.request().postData()); relayHeaders = r.request().headers();
      r.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json' }, body: JSON.stringify({ txHash: 'Q0xBSU0=', height: 12 }) });
    });
    await p.goto(`${BASE}/c#7.${SEED}`);
    await p.waitForSelector('.envelope');
    ok(p.url() === BASE + '/c', 'secret removed from URL bar: ' + p.url());
    await p.focus('.skip-link');
    await p.keyboard.press('Enter');
    await p.waitForTimeout(400);
    ok(p.url() === BASE + '/c' && (await p.evaluate(() => document.activeElement.id)) === 'main' && await p.isVisible('.envelope'), 'a11y: skip link moves focus to <main> without changing the URL or re-rendering the claim');
    ok((await p.evaluate(() => sessionStorage.getItem('flick.claim.7') || '')).includes('01'.repeat(32)), 'secret kept in this tab (sessionStorage)');
    ok(!(await p.evaluate(() => JSON.stringify(localStorage))).includes('01'.repeat(32)), 'secret not in localStorage');
    await p.reload();
    await p.waitForSelector('.envelope', { timeout: 8000 });
    ok(await p.isVisible('button:has-text("Claim 2.5 GNOT")'), '/c reload keeps the claim (sessionStorage)');
    ok(await p.waitForSelector('text=No wallet yet? Three steps', { timeout: 4000 }).then(() => true, () => false), 'onboarding box shown without a wallet');
    ok(await p.isVisible('text=Flick never creates wallets'), 'onboarding box says no wallets are created');
    ok(await p.isVisible('.note-onboard >> text=Install Adena (free, for Chrome or Firefox):') && (await p.locator('.note-onboard a').count()) === 1, 'onboarding step 1: one install link');
    ok((await p.getAttribute('[role=tab]:has-text("Paste an address")', 'aria-selected')) === 'true', 'desktop without Adena: "Paste an address" tab selected by default');
    ok(!(await p.isVisible('text=Adena is not installed')), 'desktop without Adena: no second "Adena is not installed" box');
    ok((await p.locator('.note-onboard').count()) === 1, 'exactly one onboarding box');
    { const st = await p.locator('.envelope-meta dd.pay-nothing').evaluate((el) => ({ w: getComputedStyle(el).fontWeight, c: getComputedStyle(el).color, t: el.textContent }));
      const green = await p.evaluate(() => { const s = document.createElement('span'); s.style.color = 'var(--success)'; document.body.appendChild(s); const c = getComputedStyle(s).color; s.remove(); return c; });
      ok(st.t === 'Nothing' && Number(st.w) >= 700 && st.c === green, '"You pay: Nothing" is green and bold ' + JSON.stringify(st)); }
    { const ring = await p.evaluate(() => { const e = document.querySelector('.envelope'); const cs = getComputedStyle(e, '::after'); return { right: cs.right, top: cs.top, w: cs.width, b: cs.borderTopWidth }; });
      ok(ring.right === '18px' && ring.top === '18px' && ring.w === '72px' && ring.b === '10px', 'card ring fully inside the card ' + JSON.stringify(ring)); }
    ok((await p.textContent('.envelope-memo')).includes('<b>friend</b>'), 'memo rendered as text');
    ok((await p.textContent('.envelope-amount')).includes('2.5'), 'amount shown');
    ok(await p.isVisible('.btn-hint:has-text("Choose an address above first.")'), 'disabled claim button says why');
    { const st = await p.locator('button:has-text("Claim 2.5 GNOT")').evaluate((el) => { const cs = getComputedStyle(el); const v = (n) => { const s = document.createElement('span'); s.style.color = `var(${n})`; document.body.appendChild(s); const c = getComputedStyle(s).color; s.remove(); return c; }; return { bg: cs.backgroundColor, c: cs.color, op: cs.opacity, sh: cs.boxShadow, wantBg: v('--bg-2'), wantC: v('--muted') }; });
      ok(st.bg === st.wantBg && st.c === st.wantC && st.op === '1' && st.sh === 'none', 'disabled main button: quiet grey, not a faded orange ' + JSON.stringify(st)); }
    await p.click('text=Paste an address');
    await p.click('input[placeholder="g1…"]');
    await p.evaluate(() => { window.__errMut = 0; new MutationObserver((ms) => (window.__errMut += ms.length)).observe(document.querySelector('.field-error'), { childList: true, characterData: true, subtree: true }); });
    await p.keyboard.type(TO.slice(0, 12), { delay: 10 });
    ok(!(await p.isVisible('text=That is not a valid g1 address')) && (await p.getAttribute('input[placeholder="g1…"]', 'aria-invalid')) === null && (await p.evaluate(() => window.__errMut)) === 0, 'a11y: no "invalid address" while a short address is still being typed');
    await p.fill('input[placeholder="g1…"]', 'g1bad');
    await p.locator('input[placeholder="g1…"]').blur();
    ok(await p.isVisible('text=That is not a valid g1 address'), 'invalid address rejected (on leaving the field)');
    await p.evaluate(() => (window.__errMut = 0));
    await p.focus('input[placeholder="g1…"]');
    await p.keyboard.type('xyz', { delay: 10 });
    ok((await p.evaluate(() => window.__errMut)) === 0, 'a11y: the same address error is not rewritten (re-announced) on every key');
    ok(await p.evaluate(() => { const i = document.querySelector('input[placeholder="g1…"]'); i.blur(); i.focus(); const cs = getComputedStyle(i); return i.getAttribute('aria-invalid') === 'true' && cs.outlineStyle === 'solid' && parseFloat(cs.outlineWidth) >= 2; }), 'a11y: an invalid field still shows a clear focus ring');
    ok(await p.evaluate(() => { const t = [...document.querySelectorAll('[role=tab]')]; const panel = document.querySelector('[role=tabpanel]'); return t.length === 2 && t.every((x) => x.getAttribute('aria-controls') === panel.id); }), 'a11y: address tabs point at their panel (aria-controls)');
    await p.fill('input[placeholder="g1…"]', TO);
    ok(await p.isDisabled('button:has-text("Claim")'), 'claim disabled until confirmed');
    ok(await p.isVisible('.btn-hint:has-text("Tick “I checked it” above first.")'), 'valid pasted address: the hint asks for the tick, not for an address');
    ok(await p.isVisible('.field-ok:has-text("✓ Valid g1 address")') && (await p.getAttribute('input[placeholder="g1…"]', 'class')).includes('is-valid'), 'valid pasted address: green "Valid g1 address" line');
    ok(!(await p.isVisible('.note-onboard')), 'valid address: the "No wallet yet?" steps are hidden');
    await p.check('.confirm-addr input[type=checkbox]');
    ok(!(await p.isVisible('.btn-hint')), 'hint hidden once an address is chosen');
    // Hold the chain read while the user edits the destination.
    let resumeClaim;
    const gate = new Promise(resolve => { resumeClaim = resolve; });
    await p.route(`${RPC}/**`, async route => {
      const data = JSON.parse(route.request().postData() || '{}').params?.data;
      if (data && Buffer.from(data, 'base64').toString().includes('ClaimMessage')) await gate;
      return route.fallback();
    });
    await p.click('button:has-text("Claim 2.5 GNOT")');
    await p.fill('input[placeholder="g1…"]', SENDER);
    resumeClaim();
    await p.waitForSelector('text=The address changed.', { timeout: 5000 });
    ok(!relayBody, 'claim: no relay request for a changed destination');
    await p.fill('input[placeholder="g1…"]', TO);
    await p.check('.confirm-addr input[type=checkbox]');
    await p.click('button:has-text("Claim 2.5 GNOT")');
    await p.waitForSelector('h1:text-is("2.5 GNOT is yours!")', { timeout: 8000 });
    ok(await p.isVisible('.lead:text-is("The full amount reached your wallet. You paid no gas fees.")'), 'claim success: amount in the title, full amount and gas lead');
    ok(await p.isVisible('text=Open Adena and select Flick local dev'), 'claim success next step shown');
    ok((await p.evaluate(() => window.scrollY)) === 0, 'claim success: page scrolled to the top (title not under the sticky header)');
    ok((await p.getAttribute('a:has-text("Send a Flick to someone")', 'href')) === '/send' && (await p.locator('.result .btn-primary').count()) === 1, 'claim success: one "Send a Flick to someone" button → /send');
    ok((await p.evaluate(() => sessionStorage.getItem('flick.claim.7'))) === null, 'secret removed from sessionStorage after the claim');
    ok(relayBody && relayBody.id === 7 && relayBody.to === TO && /^[0-9a-f]{128}$/.test(relayBody.sig), 'relay body ok ' + JSON.stringify(relayBody));
    { const ed = require('crypto'); const pk = ed.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(PUB, 'hex')]), format: 'der', type: 'spki' });
      ok(ed.verify(null, Buffer.from(`flick-claim:dev:${REALM}:7:${PUB}:${TO}`), pk, Buffer.from(relayBody.sig, 'hex')), 'signature verifies (node crypto) over the claim message'); }
    ok(!JSON.stringify(relayBody).includes(SEED) && !Object.values(relayHeaders).join(' ').includes(SEED), 'seed never sent to server');
    ok(!relayHeaders.referer, 'no referer header');
    await p.screenshot({ path: (process.env.SHOTS_DIR || require('os').tmpdir()) + '/e2e-claim-done.png', fullPage: true });
    await ctx.close();
  }

  // ---- send
  {
    const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript(wallet());
    const p = await ctx.newPage();
    const log = [];
    await p.route(`${RPC}/**`, rpcHandler([[/^Config\(\)$/, goq(CONFIG)]], log));
    await p.goto(`${BASE}/send`);
    await p.waitForSelector('text=Connected');
    await p.fill('.input-amount', '1.5');
    // a11y: the skip link only moves focus; a bare #main hash is not a route change (typed input kept)
    await p.focus('.skip-link');
    await p.keyboard.press('Enter');
    await p.waitForTimeout(300);
    ok(p.url() === BASE + '/send' && (await p.evaluate(() => document.activeElement.id)) === 'main' && (await p.inputValue('.input-amount')) === '1.5', 'a11y: skip link focuses <main>, keeps the typed amount and the URL');
    await p.evaluate(() => { location.hash = '#main'; });
    await p.waitForTimeout(300);
    ok((await p.inputValue('.input-amount')) === '1.5', 'a #main hash change does not re-render the page');
    await p.evaluate(() => history.replaceState(null, '', '/send'));
    { const z = await p.evaluate(() => ({ pad: parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop), hh: document.querySelector('.site-header').getBoundingClientRect().height, seg: getComputedStyle(document.querySelector('.seg-input:checked + label'), '::before').content }));
      ok(z.pad > z.hh + 8, 'a11y: scroll-padding-top clears the sticky header ' + JSON.stringify(z));
      ok(z.seg.includes('/'), 'a11y: the segment check mark has empty alt text ' + JSON.stringify(z.seg)); }
    await p.fill('textarea', 'hi​');
    ok(await p.isVisible('text=invisible or text-direction'), 'invisible memo char rejected');
    await p.fill('textarea', 'Lunch money');
    await ready(p);
    ok((await p.textContent('.bd-total')).includes('2.023258'), 'breakdown total = amount + relay fee (0.03) + network fee + storage: ' + (await p.textContent('.bd-total')));
    const netRow = await p.textContent('.bd-row:has(dt:text-is("Network fee")) dd');
    ok(/^0\.011058\s*GNOT$/.test(netRow.trim()) && !netRow.includes('≈'), 'simulated network fee for CreateLink: ' + netRow);
    ok(await p.isVisible('text=Storage (est.)'), 'storage row');
    ok(await p.isVisible('text=Estimated using a live simulation'), 'storage note');
    ok(await p.isVisible('text=Flick charges no platform fee. The relay fee pays for the claim'), 'relay fee note');
    ok((await p.textContent('.wallet-balance')).replace(/\s+/g, ' ').trim() === 'Balance 100 GNOT', 'balance shown: ' + (await p.textContent('.wallet-balance')));
    ok((await p.textContent('.bd-row dd')).includes('\u00a0GNOT'), 'non-breaking space between amount and GNOT');
    ok(await p.locator('.chip').first().evaluate((el) => el.getBoundingClientRect().height >= 28), 'chips present');
    // a11y: the breakdown is not a live region (it is rebuilt on every key) and is a valid <dl>.
    ok(await p.evaluate(() => { const d = document.querySelector('.breakdown'); return !d.hasAttribute('aria-live') && !d.closest('[aria-live]') && [...d.children].every((c) => c.tagName === 'DIV'); }), 'a11y: breakdown is a plain <dl> of rows, no aria-live');
    ok(await p.evaluate(() => !document.querySelector('.counter').closest('[aria-live]')), 'a11y: memo counter does not speak on every key');
    ok((await p.locator('.lang-toggle').count()) === 0, 'header has no language chooser');
    ok(await p.evaluate(() => { const i = document.querySelector('.input-amount'); return !(i.getAttribute('aria-describedby') || '').split(' ').some((id) => document.getElementById(id)?.querySelector('button')); }), 'a11y: quick-amount chips are not part of the amount field description');
    await p.fill('.input-amount', '1,000');
    ok(await p.isVisible('text=Which amount did you mean?') && await p.isDisabled('.amount-option:last-child'), 'send offers both readings and marks the option above 500 GNOT unavailable');
    await p.press('.input-amount', 'Tab');
    await p.keyboard.press('Enter');
    ok(await p.inputValue('.input-amount') === '1' && !(await p.isVisible('.amount-choice')), 'keyboard selection only fills in the chosen amount');
    await p.fill('.input-amount', '500.000001');
    await p.press('.input-amount', 'Tab');
    ok(await p.isVisible('text=The maximum per Flick is 500 GNOT.'), 'one ugnot above the configured maximum is rejected');
    await p.fill('.input-amount', '500');
    ok((await p.textContent('.bd-row dd')).trim().startsWith('500'), 'the full 500 GNOT is accepted in the recipient breakdown');
    await p.fill('.input-amount', '2.125');
    await p.click('.amount-option:first-child');
    ok(await p.inputValue('.input-amount') === '2.1250' && (await p.evaluate(() => window.__calls)).length === 0, 'exact three-decimal choice requires separate wallet confirmation');
    await p.fill('.input-amount', '1.5');
    await p.click('label:has-text("30 days")');
    await ready(p);
    await p.click('button:has-text("Create link")');
    await p.waitForSelector('text=Your Flick is ready', { timeout: 8000 });
    const link = await p.inputValue('.link-input');
    ok(/\/c#9\.[0-9a-f]{64}$/.test(link), 'link shown ' + link);
    const calls = await p.evaluate(() => window.__calls);
    const v = calls[0].messages[0].value;
    ok(v.func === 'CreateLink' && v.send === '1530000ugnot' && v.args[1] === '30000' && v.args[2] === '720' && v.args[3] === 'Lunch money' && /^[0-9a-f]{64}$/.test(v.args[0]), 'CreateLink msg ' + JSON.stringify(v));
    ok(calls[0].gasWanted === 25000000 && calls[0].gasFee === 25000, 'CreateLink gas: 25M wanted, fee from auth/gasprice ' + calls[0].gasWanted + '/' + calls[0].gasFee);
    const rec = await p.evaluate(() => JSON.parse(localStorage.getItem('flick.links.v1')));
    ok(rec.length === 1 && rec[0].id === 9 && link.endsWith(rec[0].seedHex), 'local record saved');
    ok(await p.isVisible('svg.qr'), 'QR rendered');
    ok(await p.isVisible('.after-list li:has-text("Changed your mind? You can cancel it anytime in My Flicks.") a.inline-link:text-is("My Flicks")'), 'cancel hint: "My Flicks" is the link inside the sentence');
    ok(await p.isVisible('.footer-tagline:has-text("The social payment layer for Gno.land.")'), 'footer tagline');
    ok(await p.isVisible('footer a[href="https://gno.land/"]:has-text("Built on Gno.land")'), 'visible network credit');
    ok(await p.isVisible('footer a[href="/THIRD_PARTY_NOTICES.txt"]'), 'visible third-party notices');
    await p.screenshot({ path: (process.env.SHOTS_DIR || require('os').tmpdir()) + '/e2e-send-done.png', fullPage: true });
    // mine page shows local record
    await p.route(`${RPC}/**`, rpcHandler([
      [/^EnvelopesBy/, goq(JSON.stringify([{ id: 9, kind: 'link', sender: SENDER, amount: 1500000, fee: 30000, created: now, expires: now + 720 * 3600, expired: false, key: v.args[0], memo: 'Lunch money' }, { id: 4, kind: 'handle', sender: SENDER, amount: 5000000, fee: 30000, created: now - 9 * 86400, expires: now - 3600, expired: true, key: 'discord:123', memo: '' }]))],
      [/^EnvelopeOf\(9\)/, goq(JSON.stringify({ id: 9, kind: 'link', sender: SENDER, amount: 1500000, fee: 30000, created: now, expires: now + 720 * 3600, expired: false, key: v.args[0], memo: 'Lunch money' }))],
    ], log));
    await p.click('a.nav-link:has-text("My Flicks")');
    await p.waitForSelector('.envs .env', { timeout: 8000 });
    await p.waitForTimeout(500);
    ok((await p.locator('.env-list .env').count()) === 2, 'two on-chain Flicks listed');
    ok(await p.isVisible('text=To a Discord user'), 'handle Flick shows the platform, not the raw handle');
    ok(!(await p.isVisible('text=discord:123')), 'raw handle hidden');
    ok(!(await p.isVisible('text=read-only')), 'read-only note hidden in Adena mode');
    ok(await p.isVisible('.env-list >> text=expires in 30 days'), 'durations rounded to one unit');
    ok(await p.isVisible('text=or cancel it yourself now'), 'own expired Flick: cancel-it-yourself help');
    ok(await p.isVisible('.local-list >> text=Every link saved in this browser is still waiting and is listed above.'), 'local list does not repeat Flicks already listed on chain');
    await p.click('.env-list .env:nth-child(2) button:text-is("Cancel")');
    ok(await p.isVisible('.env-list .env:nth-child(2) button:has-text("Yes, cancel and refund 5.03 GNOT")') && await p.isVisible('.env-list .env:nth-child(2) button:text-is("Keep it")'), 'cancel step 2: says what happens, with a way back');
    await p.click('.env-list .env:nth-child(2) button:text-is("Keep it")');
    ok(await p.isVisible('.env-list .env:nth-child(2) button:text-is("Cancel")') && !(await p.isVisible('.env-list .env:nth-child(2) button:has-text("Yes, cancel")')), '"Keep it" goes back');
    await p.click('.env-list .env:nth-child(2) button:text-is("Cancel")');
    await p.waitForSelector('.env-list .cost-preview:has-text("0.2619")');
    await p.click('.env-list .env:nth-child(2) button:has-text("Yes, cancel and refund 5.03 GNOT")');
    await p.waitForSelector('text=Cancelled: 5 GNOT and the 0.03 GNOT relay fee are back in your wallet.', { timeout: 8000 });
    await p.waitForTimeout(1500);
    ok(await p.locator('.env-list .env').count() === 1, 'confirmed cancellation overrides stale list');
    ok(await p.isVisible('text=Cancelled: 5 GNOT and the 0.03 GNOT relay fee are back in your wallet.'), 'cancel success stays visible after the list reloads');
    ok(await p.evaluate(() => document.activeElement !== document.body && /Cancelled: 5\sGNOT/.test(document.activeElement.textContent)), 'a11y: after a cancel, focus is on the success message (not lost to <body>)');
    const c2 = await p.evaluate(() => window.__calls);
    ok(c2[c2.length - 1].messages[0].value.func === 'Cancel' && c2[c2.length - 1].messages[0].value.args[0] === '4', 'Cancel(4) sent');
    ok(c2[c2.length - 1].gasWanted === 25000000, 'Cancel gas 25M');
    ok(await p.isVisible('.env-list button:has-text("Copy link")'), '/mine: saved open link can be copied');
    const oldTimer = await p.locator('.env-list .countdown').first().elementHandle();
    p.once('dialog', dialog => dialog.accept());
    await p.click('button:text-is("Forget all saved links")');
    ok(!await p.isVisible('.env-list button:has-text("Copy link")') && await p.isVisible('.env-list button:text-is("Cancel")'),
      '/mine: forgetting removes copy actions and preserves on-chain cancellation');
    const stopped = await oldTimer.evaluate(async el => {
      let updates = 0;
      const observer = new MutationObserver(() => updates++);
      observer.observe(el, { childList: true });
      await new Promise(resolve => setTimeout(resolve, 1200));
      observer.disconnect();
      return !el.isConnected && updates === 0;
    });
    ok(stopped, '/mine: replacing the list stops the previous rows’ timers');
    // A different expired envelope is still open in the pasted-address view.
    await p.route(`${RPC}/**`, rpcHandler([[/^EnvelopesBy/, goq(JSON.stringify([{
      id: 11, kind: 'handle', sender: SENDER, amount: 1000000, fee: 30000, created: now - 86400,
      expires: now - 100, expired: true, key: 'discord:222', memo: '',
    }]))]], []));
    await p.click('text=Paste an address');
    await p.fill('input[placeholder="g1…"]', SENDER);
    await p.waitForSelector('text=This Flick can still be claimed until it is refunded or cancelled.', { timeout: 8000 });
    ok(!(await p.isVisible('text=or cancel it yourself now')), 'read-only paste mode hides the cancel-it-yourself help');
    await p.screenshot({ path: (process.env.SHOTS_DIR || require('os').tmpdir()) + '/e2e-mine.png', fullPage: true });
    await ctx.close();
  }

  // ---- recipient changes while reviewing a chat send
  {
    const ctx = await b.newContext();
    await ctx.addInitScript(wallet());
    const p = await ctx.newPage();
    const id = '12'.repeat(16);
    let address = TO, posts = 0;
    await p.route(`${RPC}/**`, rpcHandler([
      [/^Config\(\)$/, goq(CONFIG)],
      [/^BindingOf/, () => goq(address ? JSON.stringify({ address, boundAt: now, attester: SENDER, probation: true }) : '')],
      [/^IntentStatus/, goq('')],
    ], []));
    await p.route(`${SERVER}/api/intent/${id}**`, route => {
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
      if (route.request().method() === 'POST') posts++;
      return route.fulfill({ status: 200, headers: cors, json: { id, platform: 'discord', recipientHandle: 'discord:42',
        recipientName: 'Sam', senderName: 'Jo', amount: '5000000', memo: '', status: 'pending',
        recipientBound: true, recipientAddress: TO, expiresAt: Math.floor(Date.now() / 1000) + 3590 } });
    });
    await p.goto(`${BASE}/confirm#i=${id}`);
    const send = p.locator('button:has-text("Send 5 GNOT to Sam")');
    await send.waitFor({ timeout: 5000 });
    for (const updated of [SENDER, '']) {
      address = updated;
      await send.click();
      const review = p.locator('button:text-is("Review recipient")');
      const prompted = await review.waitFor({ timeout: 2500 }).then(() => true, () => false);
      ok(prompted && !posts && await p.evaluate(() => !window.__calls.length),
        '/confirm: recheck before signing after ' + (address ? 'address change' : 'unlink'));
      if (!prompted) break;
      await review.click();
      await review.waitFor({ state: 'detached', timeout: 3000 });
      await send.waitFor({ timeout: 5000 });
    }
    ok(await p.isVisible('text=Sam has not set a receiving address') && await p.isVisible('text=Storage (est.)'),
      '/confirm: current chain state replaces an older address from the API');
    await ctx.close();
  }
  // ---- confirm
  {
    const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript(wallet());
    const p = await ctx.newPage();
    const log = [];
    let lookupDown = false, sent = false, senderPost = null, recordedEnvelope = 0, recordedHandle = 'discord:42';
    const settings = JSON.parse(CONFIG);
    const IID = '0123456789abcdef0123456789abcdef';
    await p.route(`${RPC}/**`, rpcHandler([
      [/^Config\(\)$/, () => goq(JSON.stringify(settings))],
      [/^BindingOf/, goq(JSON.stringify({ address: TO, boundAt: now - 3 * 86400, attester: SENDER, probation: true }))],
      [/^IntentStatus/, () => lookupDown ? goq('{') : goq(sent ? JSON.stringify({ sender: SENDER, handle: recordedHandle, amount: 5000000, envelope: recordedEnvelope, direct: !recordedEnvelope, at: now }) : '')],
      [/^EnvelopeOf/, goq('')],
    ], log));
    await p.route(`${SERVER}/api/intent/${IID}**`, async (r) => {
      const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'content-type': 'application/json' };
      if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers: cors });
      if (r.request().url().endsWith('/sender')) { senderPost = JSON.parse(r.request().postData()); return r.fulfill({ status: 200, headers: cors, body: '{"ok":true}' }); }
      r.fulfill({ status: 200, headers: cors, body: JSON.stringify({ id: IID, platform: 'discord', recipientHandle: 'discord:42', recipientName: 'Sam K.', recipientUsername: 'sam', senderName: 'alex', amount: '5000000', memo: 'for the tickets', status: 'pending', recipientBound: true, expiresAt: Math.floor(Date.now() / 1000) + 3590 }) });
    });
    await p.goto(`${BASE}/confirm#i=${IID}`);
    await p.waitForSelector('text=Send 5 GNOT to @sam on Discord');
    ok(await p.isVisible('text=set 3 days ago'), 'binding age shown');
    ok(await p.isVisible('.status-warn >> text=Heads-up: @sam set this address recently.'), 'probation: separate amber note');
    await ready(p);
    ok((await p.textContent('.bd-total')).includes('5.781221') && (await p.textContent('.bd-total')).includes('≈'), 'confirm total (bound: simulated): ' + (await p.textContent('.bd-total')));
    ok(await p.isVisible('text=Storage (est.)'), 'bound: storage row');
    ok(/Expires\s*(59|60) minutes left \(\d\d:\d\d\)/.test(await p.textContent('.envelope-meta')), 'confirm validity as a countdown: ' + (await p.textContent('.envelope-meta')));
    { const gap = await p.evaluate(() => { const b = document.querySelector('.breakdown'); const n = b.nextElementSibling; return n.getBoundingClientRect().top - b.getBoundingClientRect().bottom; });
      ok(gap >= 9, 'space between the breakdown and the next paragraph: ' + gap + 'px'); }
    ok((await p.textContent('.breakdown')).includes('0.013721'), 'SendToHandle simulated fee');
    ok(await p.isVisible('text=Refunded if delivered directly. No platform fee.'), 'confirm relay fee note');
    await p.evaluate(() => { const orig = window.__FLICK_TEST_WALLET__.DoContract; window.__FLICK_TEST_WALLET__.DoContract = async (tx) => { window.__sentFlag = true; return orig(tx); }; });
    lookupDown = true;
    await p.click('button:has-text("Send 5 GNOT to @sam")');
    await p.waitForSelector('text=Flick couldn’t check whether this transfer', { timeout: 5000 });
    ok(!senderPost && await p.evaluate(() => !window.__calls.length), '/confirm: unreadable intent stops before registration or signing');
    lookupDown = false;
    settings.minFee = 50000;
    await p.click('button:has-text("Send 5 GNOT to @sam")');
    await p.waitForSelector('text=The fees changed.', { timeout: 5000 });
    await ready(p);
    ok(!senderPost && await p.evaluate(() => !window.__calls.length) && (await p.textContent('.bd-total')).includes('5.801221'),
      '/confirm: new total reviewed before registering a sender or signing');
    // flip `sent` once DoContract is called
    const poll = setInterval(async () => { try { if (await p.evaluate(() => window.__sentFlag)) sent = true; } catch {} }, 100);
    await p.click('button:has-text("Send 5 GNOT to @sam")');
    await p.waitForSelector('text=Delivered straight to', { timeout: 10000 });
    clearInterval(poll);
    ok(await p.isVisible('h1:has-text("5 GNOT sent to @sam")') && await p.isVisible('text=Your transaction is confirmed on chain.'), 'confirm success title + lead');
    ok(!(await p.isVisible('text=Amount:')), 'confirm success: no redundant amount row');
    ok((await p.getAttribute('.result a:has-text("Back to Discord")', 'href')) === 'https://discord.com/app' && await p.isVisible('.result a:has-text("My Flicks")'), 'confirm success: "Back to Discord" next to "My Flicks"');
    const calls = await p.evaluate(() => window.__calls);
    const v = calls[0].messages[0].value;
    ok(senderPost && senderPost.address === SENDER, 'sender registered before signing');
    ok(v.func === 'SendToHandle' && JSON.stringify(v.args) === JSON.stringify(['discord:42', '50000', '0', IID, 'for the tickets']) && v.send === '5050000ugnot', 'SendToHandle msg ' + JSON.stringify(v));
    ok(log.some((e) => e.startsWith(`IntentStatus("${SENDER}", "${IID}")`)), 'IntentStatus(sender, id) queried');
    ok(calls[0].gasWanted === 40000000 && calls[0].gasFee === 40000, 'SendToHandle gas 40M');
    await p.screenshot({ path: (process.env.SHOTS_DIR || require('os').tmpdir()) + '/e2e-confirm-done.png', fullPage: true });
    // The original send created a waiting Flick, which has since closed.
    recordedEnvelope = 19;
    await p.reload();
    await p.click('button:has-text("Send 5 GNOT to @sam")');
    await p.waitForSelector('.result', { timeout: 5000 });
    ok(await p.isVisible('text=If delivery to @sam is still pending') && await p.evaluate(() => !window.__calls.length),
      '/confirm: a historical receipt does not promise a pending delivery or open the wallet');
    recordedEnvelope = 0;
    recordedHandle = 'discord:43';
    await p.reload();
    await p.click('button:has-text("Send 5 GNOT to @sam")');
    await p.waitForSelector('text=The recorded transfer does not match', { timeout: 5000 });
    ok(!await p.isVisible('.result') && await p.evaluate(() => !window.__calls.length),
      '/confirm: an unrelated receipt neither confirms nor resubmits the request');
    await p.reload();
    await p.waitForSelector('button:has-text("Send 5 GNOT to @sam")');
    await p.evaluate(() => { const now = Date.now(); Date.now = () => now + 7200_000; });
    await p.waitForSelector('text=This request is no longer open.', { timeout: 4000 });
    ok(!await p.isVisible('button:has-text("Send 5 GNOT to @sam")') && await p.evaluate(() => !window.__calls.length),
      '/confirm: expired tab closes the action without opening the wallet');
    await ctx.close();
  }

  // ---- pay
  {
    const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript(wallet());
    const p = await ctx.newPage();
    let paid = false;
    await p.route(`${RPC}/**`, rpcHandler([
      [/^Config\(\)$/, goq(CONFIG)],
      [/^PayStatus/, () => goq(JSON.stringify({ total: paid ? 2500000 : 1000, count: paid ? 2 : 1, lastPayer: SENDER, lastAt: now }))],
    ], []));
    await p.goto(`${BASE}/pay?to=${TO}&amount=2.5&ref=abc123&note=Pizza`);
    await p.waitForSelector('text=Partially paid');
    await p.waitForSelector('button:has-text("Pay remaining 2.499 GNOT")');
    ok(await p.isVisible('.meta-ref:has-text("Request ID: abc123")'), 'Request ID as small text below the address');
    { const lay = await p.evaluate(() => { const w = document.querySelector('.meta-wide'); const dl = document.querySelector('.envelope-meta'); const a = document.querySelector('.addr-block'); return { w: w.getBoundingClientRect().width, dl: dl.getBoundingClientRect().width, disp: getComputedStyle(a).display, wb: getComputedStyle(a).wordBreak }; });
      ok(Math.abs(lay.w - lay.dl) < 1 && lay.disp === 'block' && lay.wb === 'break-all', '/pay "To" spans the full width, address as a block chip ' + JSON.stringify(lay)); }
    await p.evaluate(() => { const orig = window.__FLICK_TEST_WALLET__.DoContract; window.__FLICK_TEST_WALLET__.DoContract = async (tx) => { window.__sentFlag = true; return orig(tx); }; });
    const poll = setInterval(async () => { try { if (await p.evaluate(() => window.__sentFlag)) paid = true; } catch {} }, 100);
    await ready(p);
    await p.click('button:has-text("Pay remaining 2.499 GNOT")');
    await p.waitForSelector('text=Payment sent', { timeout: 10000 });
    clearInterval(poll);
    ok(await p.isVisible('text=Paid ✓'), 'paid when total >= amount');
    const v = (await p.evaluate(() => window.__calls))[0].messages[0].value;
    ok(v.func === 'PayIfUnchanged' && v.send === '2499000ugnot' && v.args.join() === `${TO},abc123,1000`, 'Pay msg pays the remaining amount ' + v.send);
    ok((await p.evaluate(() => window.__calls))[0].gasWanted === 25000000, 'Pay gas 25M');
    await p.screenshot({ path: (process.env.SHOTS_DIR || require('os').tmpdir()) + '/e2e-pay-done.png', fullPage: true });
    await ctx.close();
  }
  // A second payer advances an open request while our own receipt is unavailable.
  {
    const ctx = await b.newContext();
    await ctx.addInitScript(wallet());
    const p = await ctx.newPage();
    let otherPaid = false;
    await p.route(`${RPC}/**`, rpcHandler([
      [/^Config\(\)$/, goq(CONFIG)],
      [/^PayStatus/, () => goq(otherPaid ? JSON.stringify({ total: 2500000, count: 1, lastPayer: TO, lastAt: now }) : '')],
    ], []));
    await p.goto(`${BASE}/pay?to=${TO}&ref=shared`);
    await p.fill('.input-amount', '2.5');
    await ready(p);
    await p.click('button:text-is("Pay")');
    await p.waitForFunction(() => window.__calls.length === 1);
    otherPaid = true;
    await p.waitForSelector('text=Payment not yet verified', { timeout: 8000 });
    ok(!await p.isVisible('text=Payment sent') && await p.isVisible('.tx-line'), '/pay: another payer cannot confirm our payment');
    await p.click('button:text-is("Check payment status")');
    await p.waitForSelector('button:text-is("Check payment status"):not([aria-busy=true])');
    ok(await p.evaluate(() => window.__calls.length === 1), '/pay: rechecking the receipt does not send again');
    await ctx.close();
  }
  // Simulate a read outage after a successful wallet response. Move the
  // browser clock forward to exercise the poll deadline without a long wait.
  {
    const ctx = await b.newContext();
    await ctx.addInitScript(wallet());
    const p = await ctx.newPage();
    let phase = 'before';
    await p.route(`${RPC}/**`, rpcHandler([
      [/^Config\(\)$/, goq(CONFIG)],
      [/^PayStatus/, () => goq(phase === 'before' ? '' : phase === 'down' ? '{' :
        JSON.stringify({ total: 2500000, count: 1, lastPayer: SENDER, lastAt: now }))],
    ], []));
    await p.goto(`${BASE}/pay?to=${TO}&ref=outage&amount=2.5`);
    await ready(p);
    await p.click('button:has-text("Pay 2.5 GNOT")');
    await p.waitForSelector('text=Confirming on chain');
    phase = 'down';
    await p.evaluate(() => { const now = Date.now(); Date.now = () => now + 60_000; });
    await p.waitForSelector('text=Payment not yet verified', { timeout: 8000 });
    ok(await p.isVisible('.tx-line') && !await p.isVisible('.burst'), '/pay: no success for a missing receipt');
    phase = 'confirmed';
    await p.click('button:text-is("Check payment status")');
    await p.waitForSelector('text=Payment sent', { timeout: 5000 });
    ok(await p.evaluate(() => window.__calls.length === 1), '/pay: late receipt verified without resubmission');
    await ctx.close();
  }
  // ---- open contributions
  {
    const ctx = await b.newContext();
    const p = await ctx.newPage();
    let count = 1;
    await p.route(`${RPC}/**`, rpcHandler([
      [/^Config\(\)$/, goq(CONFIG)],
      [/^PayStatus/, () => goq(JSON.stringify({ total: count * 1000000, count, lastPayer: SENDER, lastAt: now }))],
    ], []));
    await p.goto(`${BASE}/request`);
    await p.click('text=Paste an address');
    await p.fill('input[placeholder="g1…"]', TO);
    await p.check('.confirm-addr input[type=checkbox]');
    await p.click('button:has-text("Create request link")');
    await p.waitForSelector('text=1 GNOT received', { timeout: 5000 });
    await p.evaluate(() => { window.__changes = 0; new MutationObserver(() => window.__changes++)
      .observe(document.querySelector('.result h1'), { childList: true, characterData: true }); });
    count = 2;
    await p.evaluate(() => window.dispatchEvent(new Event('focus')));
    const updated = await p.waitForSelector('text=2 GNOT received (2 payments)', { timeout: 4500 }).then(() => true, () => false);
    ok(await p.isVisible('.lead:has-text("Received 2 GNOT")') && await p.isVisible('text=Paid to'),
      '/request: the paid heading and recipient label reflect the received total');
    ok(updated, '/request: second contribution updates the open total without reloading');
    ok(await p.evaluate(() => !window.__changes && document.querySelectorAll('.result > .burst').length === 1),
      '/request: later contributions leave the title and celebration alone');
    await ctx.close();
  }
  // ---- request: a partial payment polled again with no change is not re-announced
  {
    const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage();
    let polls = 0;
    await p.route(`${RPC}/**`, rpcHandler([[/^Config\(\)$/, goq(CONFIG)], [/^PayStatus/, () => { polls++; return goq(JSON.stringify({ total: 1000000, count: 1, lastPayer: SENDER, lastAt: now })); }]], []));
    await p.goto(`${BASE}/request`);
    await p.click('text=Paste an address');
    await p.fill('input[placeholder="g1…"]', TO);
    await p.check('.confirm-addr input[type=checkbox]');
    await p.fill('.input-amount', '2,500');
    await p.click('.amount-option:first-child');
    ok(await p.inputValue('.input-amount') === '2.5', 'request keeps the decimal amount after a comma choice');
    await p.click('button:has-text("Create request link")');
    await p.waitForSelector('text=Partially paid', { timeout: 8000 });
    await p.evaluate(() => { window.__stMut = 0; new MutationObserver((ms) => (window.__stMut += ms.length)).observe(document.querySelector('.result .status-wrap'), { childList: true, characterData: true, subtree: true }); });
    const before = polls;
    await p.waitForTimeout(5600);
    ok(polls > before && (await p.evaluate(() => window.__stMut)) === 0, `a11y: an unchanged partial payment is not re-announced on the next poll (polls ${before}->${polls})`);
    await ctx.close();
  }

  // Another payer can change a request between page load and the wallet prompt.
  {
    const ctx = await b.newContext();
    await ctx.addInitScript(wallet());
    const p = await ctx.newPage();
    let total = 500000;
    await p.route(`${RPC}/**`, rpcHandler([
      [/^Config\(\)$/, goq(CONFIG)],
      [/^PayStatus/, () => total < 0 ? goq('{') : goq(JSON.stringify({ total, count: 1, lastPayer: SENDER, lastAt: now }))],
    ], []));
    await p.goto(`${BASE}/pay?to=${TO}&amount=2.5&ref=concurrent`);
    const remaining = p.getByRole('button', { name: 'Pay remaining 2 GNOT' });
    await remaining.waitFor();
    total = -1;
    await remaining.click();
    await p.waitForSelector('text=Couldn’t check previous payments');
    ok((await p.evaluate(() => window.__calls.length)) === 0, '/pay: read failure stops signing');
    total = 1500000;
    await remaining.click();
    await p.waitForSelector('text=The payment changed');
    ok((await p.evaluate(() => window.__calls.length)) === 0, '/pay: updated balance requires fresh confirmation');
    total = 2500000;
    await ready(p);
    await p.getByRole('button', { name: 'Pay remaining 1 GNOT' }).click();
    await p.waitForSelector('button:has-text("Pay again anyway")');
    ok((await p.evaluate(() => window.__calls.length)) === 0, '/pay: another payer finished before signing');
    // A payment that lands after the last read is rejected by the realm.
    total = 0;
    await p.reload();
    await p.waitForSelector('button:has-text("Pay 2.5 GNOT")');
    await p.exposeFunction('settleOther', () => { total = 2500000; });
    await p.evaluate(() => {
      window.__FLICK_TEST_WALLET__.DoContract = async () => {
        await window.settleOther();
        return { code: 4001, status: 'failure', type: 'TRANSACTION_FAILED', data: { log: 'VM panic: payment total changed' } };
      };
    });
    await ready(p);
    await p.click('button:has-text("Pay 2.5 GNOT")');
    await p.waitForSelector('text=The payment changed', { timeout: 6000 });
    ok(await p.isVisible('button:has-text("Pay again anyway")') && !await p.isVisible('text=Payment sent'),
      '/pay: stale approval refreshes the request without claiming success');
    await ctx.close();
  }

  // ---- pay: a slow wallet + polling keeps keyboard focus on the (busy) button
  {
    const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript(wallet(1500));
    const p = await ctx.newPage();
    let paid = false;
    await p.route(`${RPC}/**`, rpcHandler([
      [/^Config\(\)$/, goq(CONFIG)],
      [/^PayStatus/, () => goq(paid ? JSON.stringify({ total: 2500000, count: 1, lastPayer: SENDER, lastAt: now }) : '')],
    ], []));
    await p.goto(`${BASE}/pay?to=${TO}&amount=2.5&ref=slow1`);
    const btnSel = 'button:has-text("Pay 2.5 GNOT")';
    await p.waitForSelector(btnSel);
    await p.waitForTimeout(400);
    await p.focus(btnSel);
    await p.keyboard.press('Enter');
    await p.waitForTimeout(500);
    const during = await p.evaluate(() => { const a = document.activeElement; return { text: (a?.textContent || '').trim(), ariaDisabled: a?.getAttribute('aria-disabled'), busy: a?.getAttribute('aria-busy'), disabled: a?.disabled, spinner: a?.classList.contains('is-busy') }; });
    ok(during.text.includes('Pay 2.5') && during.ariaDisabled === 'true' && during.busy === 'true' && during.disabled === false && during.spinner, 'a11y: focus stays on the busy Pay button during a slow action (aria-disabled, not disabled) ' + JSON.stringify(during));
    await p.keyboard.press('Enter'); // ignored while busy
    await p.waitForTimeout(1500);
    ok((await p.evaluate(() => window.__calls.length)) === 1, 'a11y: a second Enter while busy does not send a second transaction');
    paid = true;
    await p.waitForSelector('text=Payment sent', { timeout: 10000 });
    ok(await p.evaluate(() => document.activeElement?.id === 'page-title'), 'a11y: focus moves to the success title when done');
    await ctx.close();
  }
  // ---- pay: already fully paid → heading + secondary "Pay again anyway"
  {
    const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript(wallet());
    const p = await ctx.newPage();
    await p.route(`${RPC}/**`, rpcHandler([
      [/^Config\(\)$/, goq(CONFIG)],
      [/^PayStatus/, goq(JSON.stringify({ total: 2500000, count: 1, lastPayer: SENDER, lastAt: now }))],
    ], []));
    await p.goto(`${BASE}/pay?to=${TO}&amount=2.5&ref=paid1`);
    await p.waitForSelector('h1:has-text("This request is already paid")', { timeout: 8000 });
    const btn = p.locator('button:has-text("Pay again anyway")');
    ok(await btn.isVisible(), '/pay already paid: "Pay again anyway" shown');
    ok((await btn.getAttribute('class')).includes('btn-secondary') && !(await btn.getAttribute('class')).includes('btn-primary'), '/pay already paid: button is secondary');
    ok(await p.isVisible('text=1 payment)'), 'singular payment wording');
    ok(await p.isVisible('text=Someone already paid this. Only pay again if the requester asked you to.'), '/pay already paid lead');
    // remainder below the minimum payment: pay the minimum, explained
    let minPaid = false, minAmount = 100000;
    await p.route(`${RPC}/**`, rpcHandler([
      [/^Config\(\)$/, () => goq(JSON.stringify({ ...JSON.parse(CONFIG), minAmount }))],
      [/^PayStatus/, () => goq(JSON.stringify({ total: minPaid ? 1050000 : 950000, count: minPaid ? 2 : 1, lastPayer: SENDER, lastAt: now }))],
    ], []));
    await p.exposeFunction('__markPaid', () => { minPaid = true; });
    await p.goto(`${BASE}/pay?to=${TO}&amount=1&ref=min1`);
    await p.evaluate(() => { const orig = window.__FLICK_TEST_WALLET__.DoContract; window.__FLICK_TEST_WALLET__.DoContract = async (tx) => { const r = await orig(tx); await window.__markPaid(); return r; }; });
    await p.waitForSelector('button:has-text("Pay 0.1 GNOT")', { timeout: 8000 });
    ok(await p.isVisible('text=The minimum payment is 0.1 GNOT, so you’d pay 0.1 GNOT to finish this request.'), '/pay remainder < minimum: explained');
    for (minAmount of [200000, 100000]) {
      await ready(p);
      await p.click('.page-pay button:has-text("Pay 0.")');
      await p.waitForSelector(`button:has-text("Pay ${minAmount / 1000000} GNOT")`, { timeout: 5000 });
      ok(await p.evaluate(() => window.__calls.length === 0), '/pay: review updated top-up without signing ' + minAmount);
    }
    await ready(p);
    await p.click('button:has-text("Pay 0.1 GNOT")');
    await p.waitForSelector('text=Payment sent', { timeout: 10000 });
    const vmin = (await p.evaluate(() => window.__calls)).pop().messages[0].value;
    ok(vmin.send === '100000ugnot', '/pay remainder < minimum: pays the minimum ' + vmin.send);
    await p.goto(`${BASE}/pay?to=${TO}&ref=any1`);
    await p.waitForSelector('text=You choose the amount');
    const fieldBeforeWallet = await p.evaluate(() => {
      const f = document.querySelector('.input-amount'); const w = document.querySelector('.wallet-panel');
      return !!f && !!w && !!(f.compareDocumentPosition(w) & Node.DOCUMENT_POSITION_FOLLOWING);
    });
    ok(fieldBeforeWallet, '/pay any amount: amount field above the wallet block');
    await p.fill('.input-amount', '1.000');
    await p.click('.amount-option:last-child');
    ok(await p.inputValue('.input-amount') === '1000', 'open payment accepts the whole-number choice');
    await p.fill('.input-amount', '2');
    await ready(p);
    await p.click('.page-pay button.btn-primary:has-text("Pay")');
    await p.waitForFunction(() => window.__calls.length > 0, null, { timeout: 5000 });
    ok(await p.evaluate(() => window.__calls[0].messages[0].value.func === 'Pay'), 'open requests still allow independent payments');
    await ctx.close();
  }

  // ---- confirm on a phone: no wallet block, notice + "Send this page to my computer"
  {
    const ctx = await mobileCtx(b);
    await ctx.addInitScript(shareStub);
    const p = await ctx.newPage();
    const IID = 'fedcba9876543210fedcba9876543210';
    await p.route(`${RPC}/**`, rpcHandler([[/^Config\(\)$/, goq(CONFIG)], [/^BindingOf/, goq('')]], []));
    await p.route(`${SERVER}/api/intent/${IID}**`, async (r) => {
      if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers: cors });
      r.fulfill({ status: 200, headers: cors, body: JSON.stringify({ id: IID, platform: 'telegram', recipientHandle: 'telegram:42', recipientName: 'Sam K.', senderName: 'Alex', amount: '1000000', memo: 'coffee 👩‍💻', status: 'pending', recipientBound: false, expiresAt: Math.floor(Date.now() / 1000) + 3590 }) });
    });
    await p.goto(`${BASE}/confirm?i=${IID}`); // legacy link: the id moves into the fragment
    await p.waitForSelector('text=Send 1 GNOT to Sam K. on Telegram', { timeout: 8000 });
    ok(p.url().endsWith(`/confirm#i=${IID}`) && !p.url().includes('?'), 'legacy ?i= rewritten to #i= ' + p.url());
    ok(!(await p.isVisible('text=@Sam')), 'display name not prefixed with @');
    ok(await p.isVisible('text=Sending needs the Adena extension on a computer'), 'mobile /confirm notice');
    ok(/Open this page there to confirm\. (59|60) minutes left \(\d\d:\d\d\)\./.test(await p.textContent('.note-mobile')), 'expiry under 1 h: "N minutes left (HH:MM)": ' + (await p.textContent('.note-mobile')));
    ok(!(await p.isVisible('.wallet-panel')), 'mobile /confirm: wallet block replaced');
    ok(await p.locator('.cost-preview + .note').evaluate(el => parseFloat(getComputedStyle(el).marginTop) >= 12), 'mobile /confirm: space before phone notice');
    ok(await p.isVisible('.breakdown >> text=Storage (est.)'), 'unbound: storage row');
    ok((await p.textContent('.bd-total')).includes('—'), 'disconnected mobile: no invented total');
    ok(await p.isVisible('text=coffee 👩‍💻'), 'memo with ZWJ emoji kept');
    await p.click('button:has-text("Send this page to my computer")');
    const shared = await p.evaluate(() => window.__shared);
    ok(shared.length === 1 && shared[0].url.endsWith(`/confirm#i=${IID}`), 'page shared via the device share sheet ' + JSON.stringify(shared));
    await ctx.close();
  }

  // ---- claim on a phone without a wallet: send-to-myself (full link incl. fragment) + warning
  {
    const ctx = await mobileCtx(b);
    await ctx.addInitScript(shareStub);
    const p = await ctx.newPage();
    const env = { id: 7, kind: 'link', sender: SENDER, amount: 2500000, fee: 30000, created: now - 100, expires: now + 3 * 86400, expired: false, key: PUB, memo: '' };
    await p.route(`${RPC}/**`, rpcHandler([[/^EnvelopeOf\(7\)$/, goq(JSON.stringify(env))]], []));
    await p.goto(`${BASE}/c#7.${SEED}`);
    await p.waitForSelector('.envelope');
    ok(await p.isVisible('text=No wallet yet? Set up Adena (free)'), 'mobile no-wallet copy');
    await p.waitForTimeout(1200);
    ok(!(await p.isVisible('text=No wallet yet? Three steps')), 'phone: only one no-wallet box');
    ok(await p.isVisible('.note-mobile .note-sub:has-text("send it only to yourself")') && !(await p.isVisible('.note-mobile .warn-text')), 'send-to-myself warning is small muted text');
    { const st = await p.locator('.note-sub').evaluate((el) => ({ w: getComputedStyle(el).fontWeight, fs: parseFloat(getComputedStyle(el).fontSize) }));
      ok(Number(st.w) < 600 && st.fs < 15, 'warning not bold ' + JSON.stringify(st)); }
    await p.click('button:has-text("Send this link to myself")');
    const shared = await p.evaluate(() => window.__shared);
    ok(shared.length === 1 && shared[0].url === `${BASE}/c#7.${SEED}`, 'full link incl. fragment handed to the share sheet only');
    // claim on the phone, then "Send a Flick to someone" shares an invitation (no /send on phones)
    let relayed = false;
    await p.route(`${RPC}/**`, rpcHandler([
      [/^EnvelopeOf\(7\)$/, () => goq(relayed ? '' : JSON.stringify(env))],
      [/^ClaimMessage/, () => goq(`flick-claim:dev:${REALM}:7:${PUB}:${TO}`)],
    ], []));
    await p.route(`${SERVER}/relay/claim`, (r) => {
      if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers: cors });
      relayed = true;
      r.fulfill({ status: 200, headers: cors, body: JSON.stringify({ txHash: 'Q0xBSU0=', height: 12 }) });
    });
    await p.fill('input[placeholder="g1…"]', TO);
    ok(!(await p.isVisible('.note-mobile')), 'phone: the no-wallet box hides once a valid address is pasted');
    await p.check('.confirm-addr input[type=checkbox]');
    await p.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await p.click('button:has-text("Claim 2.5 GNOT")');
    await p.waitForSelector('h1:text-is("2.5 GNOT is yours!")', { timeout: 8000 });
    ok((await p.evaluate(() => window.scrollY)) === 0 && await p.locator('#page-title').evaluate((el) => el.getBoundingClientRect().top > (document.querySelector('.site-header')?.getBoundingClientRect().bottom ?? 0)), 'phone claim success: scrolled to the top, title below the sticky header');
    ok((await p.locator('.result .btn-primary').count()) === 1 && !(await p.isVisible('a[href="/send"].btn')), 'phone claim success: one button, not /send');
    await p.click('button:has-text("Send a Flick to someone")');
    const sh2 = await p.evaluate(() => window.__shared);
    ok(sh2.length === 2 && sh2[1].url === `${BASE}/` && /Flick/.test(sh2[1].text) && !sh2[1].url.includes('#'), 'phone claim success: shares an invitation to try Flick ' + JSON.stringify(sh2[1]));
    await ctx.close();
  }

  // ---- send while gas is 15x: relay fee raised to 1.5 × the ClaimLink estimate (12.5M gas)
  {
    const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript(wallet());
    const p = await ctx.newPage();
    await p.route(`${RPC}/**`, rpcHandler([[/^Config\(\)$/, goq(CONFIG)]], [], '15ugnot'));
    await p.goto(`${BASE}/send`);
    await p.waitForSelector('text=Connected');
    await p.fill('.input-amount', '1.5');
    await p.waitForSelector('text=Above the 0.03 GNOT minimum because network fees are higher', { timeout: 4000 }).catch(() => null);
    const feeRow = await p.textContent('.bd-row:has(dt:text-is("Relay fee")) dd');
    ok(/^0\.28125\s*GNOT$/.test(feeRow.trim()), 'gas 15x: relay fee in the breakdown raised to 0.28125: ' + feeRow);
    ok(await p.isVisible('text=Above the 0.03 GNOT minimum because network fees are higher'), 'gas 15x: breakdown says why the relay fee is higher');
    await ready(p);
    await p.click('button:has-text("Create link")');
    await p.waitForTimeout(1500);
    const tx = (await p.evaluate(() => window.__calls))[0];
    const v = tx?.messages[0].value;
    ok(tx?.gasFee === 375000 && v.func === 'CreateLink' && v.args[1] === '281250' && v.send === '1781250ugnot', 'gas 15x: CreateLink uses 0.375 GNOT for gas and 0.28125 GNOT for the relay');
    await ctx.close();
  }

  // ---- claim while gas is far above the cap: no self-submit button that could only fail
  {
    const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript(wallet());
    const p = await ctx.newPage();
    const env = { id: 7, kind: 'link', sender: SENDER, amount: 400000, fee: 30000, created: now - 100, expires: now + 3 * 86400, expired: false, key: PUB, memo: '' };
    await p.route(`${RPC}/**`, rpcHandler([
      [/^EnvelopeOf\(7\)$/, goq(JSON.stringify(env))],
      [/^ClaimMessage/, (e) => goq(`flick-claim:dev:${REALM}:7:${PUB}:${e.match(/"(g1[0-9a-z]+)"\)$/)[1]}`)],
    ], [], '50ugnot'));
    await p.route(`${SERVER}/relay/claim`, (r) => {
      if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers: cors });
      r.fulfill({ status: 503, headers: cors, body: JSON.stringify({ error: 'high', code: 'gas_price_high' }) });
    });
    await p.goto(`${BASE}/c#7.${SEED}`);
    await p.waitForSelector('.envelope');
    await p.click('text=Paste an address');
    await p.fill('input[placeholder="g1…"]', TO);
    await p.check('.confirm-addr input[type=checkbox]');
    await p.click('button:has-text("Claim 0.4 GNOT")');
    await p.waitForSelector('.self-submit:not([hidden])', { timeout: 8000 });
    ok(await p.isVisible('text=would cost about 1.5 GNOT in network fees right now'), 'gas spike: self-submit explains the fee is too high');
    ok(!(await p.isVisible('button:has-text("Submit it myself with Adena")')), 'gas spike: no self-submit button');
    ok((await p.evaluate(() => window.__calls)).length === 0, 'gas spike: wallet never asked');
    await ctx.close();
  }

  // ---- claim: the relay's answer is lost (502) but the envelope is gone → "check your wallet", and a reload says where it went
  {
    const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage();
    const env = { id: 7, kind: 'link', sender: SENDER, amount: 400000, fee: 30000, created: now - 100, expires: now + 3 * 86400, expired: false, key: PUB, memo: '' };
    let landed = false;
    await p.route(`${RPC}/**`, rpcHandler([
      [/^EnvelopeOf\(7\)$/, () => goq(landed ? '' : JSON.stringify(env))],
      [/^ClaimMessage/, (e) => goq(`flick-claim:dev:${REALM}:7:${PUB}:${e.match(/"(g1[0-9a-z]+)"\)$/)[1]}`)],
    ], []));
    await p.route(`${SERVER}/relay/claim`, (r) => {
      if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers: cors });
      landed = true; // the claim lands, the answer doesn't make it back
      r.fulfill({ status: 502, headers: cors, body: 'Bad Gateway' });
    });
    await p.goto(`${BASE}/c#7.${SEED}`);
    await p.waitForSelector('.envelope');
    await p.click('text=Paste an address');
    await p.fill('input[placeholder="g1…"]', TO);
    await p.check('.confirm-addr input[type=checkbox]');
    await p.click('button:has-text("Claim 0.4 GNOT")');
    ok(await p.waitForSelector(`text=Your claim may have gone through without us hearing back: check the wallet ${TO}`, { timeout: 8000 }).then(() => true, () => false), 'lost relay answer + gone: points to the wallet it was sent to');
    await p.reload();
    ok(await p.waitForSelector('text=A claim from this browser was sent to this address.', { timeout: 8000 }).then(() => true, () => false), 'reload after a lost answer: gone page names the address the claim went to');
    await ctx.close();
  }

  // ---- claim: relay out of gas money (503) → submit it yourself with Adena
  {
    const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript(wallet());
    const p = await ctx.newPage();
    const env = { id: 7, kind: 'link', sender: SENDER, amount: 2500000, fee: 30000, created: now - 100, expires: now + 3 * 86400, expired: false, key: PUB, memo: '' };
    await p.route(`${RPC}/**`, rpcHandler([
      [/^EnvelopeOf\(7\)$/, goq(JSON.stringify(env))],
      [/^ClaimMessage/, (e) => goq(`flick-claim:dev:${REALM}:7:${PUB}:${e.match(/"(g1[0-9a-z]+)"\)$/)[1]}`)],
    ], []));
    await p.route(`${SERVER}/relay/claim`, (r) => {
      if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers: cors });
      r.fulfill({ status: 503, headers: cors, body: JSON.stringify({ error: 'relayer has no gas money', code: 'relay_unfunded' }) });
    });
    await p.goto(`${BASE}/c#7.${SEED}`);
    await p.waitForSelector('.envelope');
    await p.click('text=Paste an address');
    await p.fill('input[placeholder="g1…"]', TO);
    await p.check('.confirm-addr input[type=checkbox]');
    // Keyboard: press the claim button with Enter, so focus handling after the failure is tested.
    await p.focus('button:has-text("Claim 2.5 GNOT")');
    await p.keyboard.press('Enter');
    await p.waitForSelector('text=out of gas money', { timeout: 8000 });
    await p.waitForSelector('.self-submit button', { timeout: 4000 });
    ok(await p.evaluate(() => document.activeElement?.textContent?.includes('Submit it myself with Adena')), 'a11y: after the relay failure focus moves to "Submit it myself" (not back to the top): ' + await p.evaluate(() => document.activeElement?.tagName + ' ' + (document.activeElement?.textContent || '').slice(0, 40)));
    ok(await p.evaluate(() => { const b = document.querySelector('.self-submit button'); const d = document.getElementById(b.getAttribute('aria-describedby') || ''); return !!d && d.textContent.includes('relay fee'); }), 'a11y: self-submit button described by its explanation');
    ok(await p.evaluate(() => { const r = [...document.querySelectorAll('.status-warn')].find((e) => e.textContent.includes('out of gas money')); return r && r.getAttribute('role') === 'status'; }), 'a11y: relay warning is in a persistent role=status region');
    ok(await p.isVisible('text=Your GNOT is safe; try again later'), 'relay_unfunded message (translated, not the server text)');
    ok(!(await p.isVisible('text=relayer has no gas money')), 'server English text not shown for a known code');
    ok(await p.isVisible('.status-warn >> text=out of gas money') && !(await p.isVisible('.status-error')), 'relay failure uses warn styling, not red');
    ok(await p.isVisible('text=receive the 0.03 GNOT relay fee'), 'self-submit copy mentions fee');
    ok(await p.isVisible('text=pay about 0.03 GNOT'), 'self-submit network fee (ClaimLink 30M gas)');
    ok(await p.isVisible('.self-submit >> text=Goes to'), 'self-submit "Goes to" label');
    ok((await p.getAttribute('button:has-text("Submit it myself with Adena")', 'class')).includes('btn-primary'), 'after a 503 the self-submit button is primary');
    await p.click('button:has-text("Submit it myself with Adena")');
    await p.waitForSelector('h1:text-is("2.5 GNOT is yours!")', { timeout: 8000 });
    const v = (await p.evaluate(() => window.__calls))[0].messages[0].value;
    ok(await p.isVisible('text=Your wallet paid the network fee and received the 0.03 GNOT relay fee.') &&
      !await p.isVisible('text=you paid nothing'), 'self-submit receipt shows the wallet cost and relay fee');
    ok((await p.evaluate(() => window.__calls))[0].gasWanted === 30000000, 'ClaimLink self-submit gas 30M');
    ok(v.func === 'ClaimLink' && v.args[0] === '7' && v.args[1] === TO && /^[0-9a-f]{128}$/.test(v.args[2]) && v.send === '', 'self-submitted ClaimLink(id, to, sig) ' + JSON.stringify(v.args.slice(0, 2)));
    ok(!JSON.stringify(v).includes(SEED), 'seed not in the transaction');
    await ctx.close();
  }

  // ---- claim: self-submit re-checks EnvelopeOf right before the wallet (claimed meanwhile → no wallet call)
  {
    const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript(wallet());
    const p = await ctx.newPage();
    const env = { id: 7, kind: 'link', sender: SENDER, amount: 2500000, fee: 30000, created: now - 100, expires: now + 3 * 86400, expired: false, key: PUB, memo: '' };
    let gone = false;
    await p.route(`${RPC}/**`, rpcHandler([
      [/^EnvelopeOf\(7\)$/, () => goq(gone ? '' : JSON.stringify(env))],
      [/^ClaimMessage/, (e) => goq(`flick-claim:dev:${REALM}:7:${PUB}:${e.match(/"(g1[0-9a-z]+)"\)$/)[1]}`)],
    ], []));
    await p.route(`${SERVER}/relay/claim`, (r) => {
      if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers: cors });
      r.fulfill({ status: 503, headers: cors, body: JSON.stringify({ error: 'busy', code: 'busy' }) });
    });
    await p.goto(`${BASE}/c#7.${SEED}`);
    await p.waitForSelector('.envelope');
    await p.click('text=Paste an address');
    await p.fill('input[placeholder="g1…"]', TO);
    await p.check('.confirm-addr input[type=checkbox]');
    await p.click('button:has-text("Claim 2.5 GNOT")');
    await p.waitForSelector('button:has-text("Submit it myself with Adena")', { timeout: 8000 });
    gone = true; // e.g. the relay's broadcast landed after all
    await p.click('button:has-text("Submit it myself with Adena")');
    await p.waitForSelector('.self-submit >> text=This Flick was just claimed, cancelled or refunded.', { timeout: 8000 });
    ok(((await p.evaluate(() => window.__calls)) || []).length === 0, 'self-submit: envelope gone right before signing → no wallet call');
    ok(await p.isDisabled('button:has-text("Submit it myself with Adena")'), 'self-submit button disabled once the Flick is gone');
    // Picking another address afterwards must not switch the claim button back on.
    await p.fill('input[placeholder="g1…"]', SENDER);
    await p.check('.confirm-addr input[type=checkbox]');
    await p.waitForTimeout(200);
    ok(await p.isDisabled('button:has-text("Claim 2.5 GNOT")'), 'gone via self-submit: claim button stays off after changing the address');
    await ctx.close();
  }

  // ---- claim: no answer at all from the relay (network/timeout) → watch the Flick, no self-submit; it lands → "check your wallet"
  {
    const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript(wallet());
    await ctx.addInitScript(() => { window.__FLICK_TEST_CLAIM_WATCH__ = { windowMs: 4000, everyMs: 300 }; });
    const p = await ctx.newPage();
    const env = { id: 7, kind: 'link', sender: SENDER, amount: 2500000, fee: 30000, created: now - 100, expires: now + 3 * 86400, expired: false, key: PUB, memo: '' };
    let landed = false;
    await p.route(`${RPC}/**`, rpcHandler([
      [/^EnvelopeOf\(7\)$/, () => goq(landed ? '' : JSON.stringify(env))],
      [/^ClaimMessage/, (e) => goq(`flick-claim:dev:${REALM}:7:${PUB}:${e.match(/"(g1[0-9a-z]+)"\)$/)[1]}`)],
    ], []));
    await p.route(`${SERVER}/relay/claim`, (r) => {
      if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers: cors });
      r.abort('timedout');
    });
    await p.goto(`${BASE}/c#7.${SEED}`);
    await p.waitForSelector('.envelope');
    await p.click('text=Paste an address');
    await p.fill('input[placeholder="g1…"]', TO);
    await p.check('.confirm-addr input[type=checkbox]');
    await p.click('button:has-text("Claim 2.5 GNOT")');
    ok(await p.waitForSelector('text=No answer from the relay yet.', { timeout: 8000 }).then(() => true, () => false), 'no answer: says it is checking the chain');
    await p.waitForTimeout(800);
    ok(!(await p.isVisible('button:has-text("Submit it myself with Adena")')), 'no answer: no self-submit while the relay may still be sending it');
    ok(await p.isDisabled('button:has-text("Claim 2.5 GNOT")'), 'no answer: claim button off while watching');
    // Changing the address while watching keeps the busy spinner (only style classes are swapped).
    await p.fill('input[placeholder="g1…"]', SENDER);
    await p.waitForTimeout(100);
    ok(await p.$eval('button:has-text("Claim 2.5 GNOT")', (el) => el.classList.contains('is-busy')), 'no answer: changing the address while watching keeps the busy spinner');
    landed = true; // the relay's claim lands after all
    ok(await p.waitForSelector(`text=Your claim may have gone through without us hearing back: check the wallet ${TO}`, { timeout: 8000 }).then(() => true, () => false), 'no answer, then gone: points to the wallet it was sent to');
    ok(!(await p.isVisible('button:has-text("Submit it myself with Adena")')) && (await p.isDisabled('button:has-text("Claim 2.5 GNOT")')), 'no answer, then gone: nothing to submit again');
    ok(((await p.evaluate(() => window.__calls)) || []).length === 0, 'no answer: wallet never asked');
    await ctx.close();
  }

  // The relay acknowledges without a receipt, and the RPC fails during the watch.
  {
    const ctx = await b.newContext();
    await ctx.addInitScript(wallet());
    await ctx.addInitScript(() => { window.__FLICK_TEST_CLAIM_WATCH__ = { windowMs: 500, everyMs: 100 }; });
    const p = await ctx.newPage();
    const env = { id: 7, kind: 'link', sender: SENDER, amount: 2500000, fee: 30000, created: now, expires: now + 86400, expired: false, key: PUB, memo: '' };
    let readsDown = false, claims = 0;
    await p.route(`${RPC}/**`, rpcHandler([
      [/^EnvelopeOf\(7\)$/, () => goq(readsDown ? '{' : JSON.stringify(env))],
      [/^ClaimMessage/, goq(`flick-claim:dev:${REALM}:7:${PUB}:${TO}`)],
    ], []));
    await p.route(`${SERVER}/relay/claim`, r => {
      if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers: cors });
      claims++;
      readsDown = true;
      return r.fulfill({ status: 200, headers: cors, body: '{}' });
    });
    await p.goto(`${BASE}/c#7.${SEED}`);
    await p.click('text=Paste an address');
    await p.fill('input[placeholder="g1…"]', TO);
    await p.check('.confirm-addr input[type=checkbox]');
    await p.click('button:has-text("Claim 2.5 GNOT")');
    await p.waitForSelector('button:has-text("Check claim status")', { timeout: 5000 });
    ok(await p.isDisabled('button:has-text("Claim 2.5 GNOT")') && !(await p.isVisible('.self-submit')),
      'missing receipt and unavailable chain keep both claim paths locked');
    readsDown = false;
    await p.click('button:has-text("Check claim status")');
    await p.waitForSelector('button:has-text("Check claim status")', { state: 'detached', timeout: 5000 });
    ok(claims === 1 && await p.evaluate(() => !window.__calls.length) && await p.isVisible('.envelope'),
      'status retry reads the envelope without sending again');
    await ctx.close();
  }

  // ---- leaving an in-progress claim watch
  {
    const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript(wallet());
    await ctx.addInitScript(() => { window.__FLICK_TEST_CLAIM_WATCH__ = { windowMs: 60000, everyMs: 5000 }; });
    const p = await ctx.newPage();
    const env = { id: 7, kind: 'link', sender: SENDER, amount: 2500000, fee: 30000, created: now - 100, expires: now + 3 * 86400, expired: false, key: PUB, memo: '' };
    await p.route(`${RPC}/**`, rpcHandler([
      [/^EnvelopeOf\(7\)$/, goq(JSON.stringify(env))],
      [/^ClaimMessage/, (e) => goq(`flick-claim:dev:${REALM}:7:${PUB}:${e.match(/"(g1[0-9a-z]+)"\)$/)[1]}`)],
    ], []));
    await p.route(`${SERVER}/relay/claim`, (r) => {
      if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers: cors });
      r.fulfill({ status: 503, headers: cors, body: JSON.stringify({ error: 'pending', code: 'claim_pending' }) });
    });
    await p.goto(`${BASE}/c#7.${SEED}`);
    await p.waitForSelector('.envelope');
    await p.click('text=Paste an address');
    await p.fill('input[placeholder="g1…"]', TO);
    await p.check('.confirm-addr input[type=checkbox]');
    await p.click('button:has-text("Claim 2.5 GNOT")');
    await p.waitForSelector('text=Checking whether it went through', { timeout: 8000 });
    await p.waitForTimeout(300);
    await p.click('a[data-nav][href="/mine"]');
    ok(await p.waitForSelector('.page-mine', { timeout: 1500 }).then(() => true, () => false), 'claim watch allows immediate navigation');
    await ctx.close();
  }

  // ---- claim: an earlier attempt from this tab went to the same address; a clear 404 later still says "maybe yours"
  {
    const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript(wallet());
    const p = await ctx.newPage();
    const env = { id: 7, kind: 'link', sender: SENDER, amount: 2500000, fee: 30000, created: now - 100, expires: now + 3 * 86400, expired: false, key: PUB, memo: '' };
    let landed = false, n = 0;
    await p.route(`${RPC}/**`, rpcHandler([
      [/^EnvelopeOf\(7\)$/, () => goq(landed ? '' : JSON.stringify(env))],
      [/^ClaimMessage/, (e) => goq(`flick-claim:dev:${REALM}:7:${PUB}:${e.match(/"(g1[0-9a-z]+)"\)$/)[1]}`)],
    ], []));
    await p.route(`${SERVER}/relay/claim`, (r) => {
      if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers: cors });
      if (++n === 1) return r.fulfill({ status: 503, headers: cors, body: JSON.stringify({ error: 'busy', code: 'busy' }) });
      landed = true; // the first attempt's claim was the one that went through
      r.fulfill({ status: 404, headers: cors, body: JSON.stringify({ error: 'gone', code: 'not_found' }) });
    });
    await p.goto(`${BASE}/c#7.${SEED}`);
    await p.waitForSelector('.envelope');
    await p.click('text=Paste an address');
    await p.fill('input[placeholder="g1…"]', TO);
    await p.check('.confirm-addr input[type=checkbox]');
    await p.click('button:has-text("Claim 2.5 GNOT")');
    await p.waitForSelector('button:has-text("Submit it myself with Adena")', { timeout: 8000 });
    await p.click('button:has-text("Claim 2.5 GNOT")');
    ok(await p.waitForSelector(`text=Your claim may have gone through without us hearing back: check the wallet ${TO}`, { timeout: 8000 }).then(() => true, () => false), 'retry to the same address answered 404: "may be yours", not "claimed by someone"');
    ok(!(await p.isVisible('.status-error >> text=This Flick was just claimed, cancelled or refunded.')), 'retry to the same address: no hard "gone" error');
    await ctx.close();
  }

  // ---- claim errors: user-friendly copy and self-submit eligibility
  for (const c of [
    { status: 409, body: { error: 'The network fee is higher than this link\'s relay fee right now. Try again later.', code: 'fee_too_low' }, text: 'higher than this Flick’s relay fee', self: true },
    { status: 409, body: { error: 'That address can\'t receive this Flick. Enter your own wallet address.', code: 'claim_rejected', reason: 'bad_recipient' }, text: 'That address can’t receive this Flick', self: false },
    { status: 503, body: { error: 'Server busy.', code: 'busy' }, text: 'The relay is busy right now.', self: true },
    { status: 503, body: { error: 'The claim was sent but not confirmed yet.', code: 'claim_pending' }, text: 'Your claim was sent but not yet confirmed. Checking whether it went through: please wait here before trying again.', self: false },
  ]) {
    const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript(wallet());
    // claim_pending: the page watches the Flick for a while (shortened here) before offering anything.
    await ctx.addInitScript(() => { window.__FLICK_TEST_CLAIM_WATCH__ = { windowMs: 2500, everyMs: 300 }; });
    const p = await ctx.newPage();
    const env = { id: 7, kind: 'link', sender: SENDER, amount: 2500000, fee: 30000, created: now - 100, expires: now + 3 * 86400, expired: false, key: PUB, memo: '' };
    await p.route(`${RPC}/**`, rpcHandler([
      [/^EnvelopeOf\(7\)$/, goq(JSON.stringify(env))],
      [/^ClaimMessage/, (e) => goq(`flick-claim:dev:${REALM}:7:${PUB}:${e.match(/"(g1[0-9a-z]+)"\)$/)[1]}`)],
    ], []));
    await p.route(`${SERVER}/relay/claim`, (r) => {
      if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers: cors });
      r.fulfill({ status: c.status, headers: cors, body: JSON.stringify(c.body) });
    });
    await p.goto(`${BASE}/c#7.${SEED}`);
    await p.waitForSelector('.envelope');
    await p.click('text=Paste an address');
    await p.fill('input[placeholder="g1…"]', TO);
    await p.check('.confirm-addr input[type=checkbox]');
    await p.click('button:has-text("Claim 2.5 GNOT")');
    const shown = await p.waitForSelector(`text=${c.text}`, { timeout: 8000 }).then(() => true, () => false);
    ok(shown, `/c ${c.body.code}: translated message`);
    ok(!(await p.isVisible(`text=${c.body.error}`)), `/c ${c.body.code}: server English text not shown`);
    await p.waitForTimeout(300);
    const selfShown = await p.isVisible('button:has-text("Submit it myself with Adena")');
    ok(selfShown === c.self, `/c ${c.body.code}: self-submit ${c.self ? 'offered' : 'not offered'}`);
    if (c.body.code === 'claim_pending') {
      ok(await p.isDisabled('button:has-text("Claim 2.5 GNOT")'), `/c claim_pending: claim button stays disabled (no resubmit)`);
      ok(await p.isVisible(`.status-warn >> text=${c.text}`), `/c claim_pending: warn styling`);
      // Still there once the watch is over: it did not land → claim again or submit it yourself.
      const notLanded = 'The claim did not go through: this Flick is still waiting.';
      ok(await p.waitForSelector(`text=${notLanded}`, { timeout: 8000 }).then(() => true, () => false), `/c claim_pending: after the watch, says it did not land`);
      ok(await p.isVisible('button:has-text("Submit it myself with Adena")'), `/c claim_pending: self-submit offered after the watch`);
      ok(!(await p.isDisabled('button:has-text("Claim 2.5 GNOT")')), `/c claim_pending: claim button usable again after the watch`);
    }
    await ctx.close();
  }

  // ---- delayed wallet confirmation
  {
    const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript(wallet(1500));
    const p = await ctx.newPage();
    await p.route(`${RPC}/**`, rpcHandler([[/^Config\(\)$/, goq(CONFIG)]], []));
    await p.goto(`${BASE}/send`);
    await p.waitForSelector('text=Connected');
    await p.fill('.input-amount', '2');
    await ready(p);
    await p.click('button:has-text("Create link")');
    await p.waitForSelector('text=Approve the transaction in Adena');
    ok(await p.isDisabled('button:has-text("Create link")'), 'submission locked during wallet request');
    await p.waitForSelector('text=Your Flick is ready', { timeout: 8000 });
    ok(/\/c#9\.[0-9a-f]{64}$/.test(await p.inputValue('.link-input')), 'link displayed after delayed confirmation');
    await ctx.close();
  }

  // ---- English even with a non-English browser and a preference from a previous version
  {
    const ctx = await b.newContext({ viewport: { width: 1280, height: 900 }, locale: 'tr-TR' });
    await ctx.addInitScript(() => { if (location.protocol === 'http:' || location.protocol === 'https:') localStorage.setItem('flick.lang', 'tr'); });
    await ctx.addInitScript(wallet());
    const p = await ctx.newPage();
    await p.route(`${RPC}/**`, rpcHandler([[/^Config\(\)$/, goq(CONFIG)]], []));
    await p.goto(`${BASE}/send`);
    await p.waitForSelector('h1:text-is("Send by link")', { timeout: 8000 });
    ok(await p.evaluate(() => localStorage.getItem('flick.lang') === 'tr' && document.documentElement.lang === 'en' && !document.querySelector('.lang-toggle')), 'English only, ignoring browser and legacy preference');
    ok((await p.getAttribute('.input-amount', 'placeholder')) === '0.00', 'English placeholder');
    await p.fill('.input-amount', '2,5');
    await p.waitForTimeout(200);
    await ready(p);
    ok((await p.textContent('.bd-total')).includes('3.023258'), 'decimal comma input is displayed with a decimal point');
    ok(await p.isVisible('text=Network fee'), 'English network fee label');
    await p.route(`${RPC}/**`, rpcHandler([[/^Config\(\)$/, goq(CONFIG)], [/^PayStatus/, goq('')]], []));
    await p.goto(`${BASE}/pay?to=${TO}&amount=1234.5&ref=locale1`);
    await p.waitForSelector('.envelope-amount');
    ok((await p.textContent('.envelope-amount')).includes('1,234.5'), 'English grouping and decimals');
    await ctx.close();
  }

  // ---- landing: recorded local claim on desktop and mobile
  {
    const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage();
    await p.route(`${RPC}/**`, rpcHandler([], []));
    await p.goto(`${BASE}/`);
    await p.click('.receipt-button');
    ok(await p.isVisible('dialog[open] >> text=1.5 GNOT') && await p.isVisible('.receipt-gas >> text=0 GNOT') && await p.isVisible('.receipt-start >> text=0 GNOT'), 'recorded claim amounts');
    ok((await p.textContent('.receipt')).includes(SITE_CFG.demoClaim.hash) && await p.isVisible('dialog >> text=temporary local chain'), 'receipt includes the full hash and local disclosure');
    await p.keyboard.press('Escape');
    ok(await p.isHidden('dialog') && await p.locator('.receipt-button').evaluate(el => el === document.activeElement), 'returns focus to receipt button');
    ok(!(await p.isVisible('.hero-hint')), 'desktop: no phone hint');
    await p.screenshot({ path: (process.env.SHOTS_DIR || require('os').tmpdir()) + '/e2e-home.png' });
    await ctx.close();
    const m = await mobileCtx(b);
    const q = await m.newPage();
    await q.route(`${RPC}/**`, rpcHandler([], []));
    await q.goto(`${BASE}/?demo=claim`);
    await q.waitForSelector('.receipt[open]');
    ok(await q.isVisible('text=Send with Adena on desktop. Claim or request here.'), 'phone landing hint under the CTAs');
    ok(await q.locator('.receipt').evaluate(el => el.scrollWidth <= el.clientWidth) && await q.isVisible('.close-receipt'), 'receipt fits a phone');
    await q.click('.close-receipt');
    await q.route(`${BASE}/config.json`, async route => {
      const data = await (await route.fetch()).json();
      delete data.demoClaim;
      data.discordInviteUrl = 'https://discord.com/oauth2/authorize?client_id=123';
      data.telegramBotUrl = 'https://t.me/FlickExampleBot';
      await route.fulfill({json:data});
    });
    await q.reload();
    await q.waitForSelector('.hero h1');
    ok(await q.locator('.cta-final a[href^="https://discord.com/"]').count() === 1 &&
       await q.locator('.cta-final a[href="https://t.me/FlickExampleBot?startgroup=flick"]').count() === 1, 'configured community links in the final call to action');
    ok(await q.locator('.receipt-button').count() === 0 && await q.isVisible('.hero .btn-primary'), 'unconfigured chain shows no demo claim and keeps send available');
    await q.screenshot({ path: (process.env.SHOTS_DIR || require('os').tmpdir()) + '/e2e-home-phone.png', fullPage: true });
    await m.close();
  }

  // ---- English landing page with a non-English browser: title and CTAs above the fold (phone + laptop); phone stats grid has no hole
  {
    const STATS = JSON.stringify({ envelopes: 10, delivered: 12500000, deliveries: 7, open: 3, senders: 4, handles: 5 });
    for (const [label, mk] of [['390×844', (b) => b.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: MOBILE_UA, locale: 'tr-TR' })], ['1280×800', (b) => b.newContext({ viewport: { width: 1280, height: 800 }, locale: 'tr-TR' })]]) {
      const ctx = await mk(b);
      const q = await ctx.newPage();
      await q.route(`${RPC}/**`, rpcHandler([[/^Stats\(\)$/, goq(STATS)]], []));
      await q.goto(`${BASE}/`);
      await q.waitForSelector('.hero h1');
      ok((await q.textContent('.hero h1')) === 'The social payment layer for Gno.land.', `English home title (${label})`);
      ok((await q.textContent('.hero .lead')) === 'A username, a message or a private link is all it takes to get started. Your friends don’t even need a wallet yet.' &&
         (await q.textContent('.ways-lead')) === 'Flick makes sending and receiving GNOT simple, social and accessible to everyone.' &&
         await q.getAttribute('.request-strip a', 'href') === '/request', `social payment examples and request link (${label})`);
      const bottoms = await q.evaluate(() => [...document.querySelectorAll('.hero .cta-row .btn')].map((e) => e.getBoundingClientRect().bottom));
      const vh = await q.evaluate(() => innerHeight);
      ok(bottoms.length === 2 && bottoms.every((y) => y <= vh), `English CTAs above the fold at ${label}: ${bottoms.map(Math.round)} ≤ ${vh}`);
      ok(await q.isVisible('.cta-final h2:has-text("Bring Flick to your community.")'), `English final title (${label})`);
      ok(await q.isVisible('.footer-tagline:has-text("The social payment layer for Gno.land.")'), `English footer tagline (${label})`);
      await q.waitForSelector('.stats-grid .stat');
      if (label === '390×844') {
        const g = await q.evaluate(() => { const t = [...document.querySelectorAll('.stats-grid .stat')]; const grid = document.querySelector('.stats-grid').getBoundingClientRect(); const last = t[t.length - 1].getBoundingClientRect(); return { n: t.length, lw: last.width, gw: grid.width }; });
        ok(g.n === 5 && Math.abs(g.lw - g.gw) < 1, 'phone stats grid: the odd last tile spans the full row ' + JSON.stringify(g));
        await q.screenshot({ path: (process.env.SHOTS_DIR || require('os').tmpdir()) + '/e2e-home-phone.png' });
      }
      await ctx.close();
    }
  }

  // ---- dark mode: the selected expiry segment is visible
  {
    const ctx = await b.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: 'dark' });
    await ctx.addInitScript(wallet());
    const p = await ctx.newPage();
    await p.route(`${RPC}/**`, rpcHandler([[/^Config\(\)$/, goq(CONFIG)]], []));
    await p.goto(`${BASE}/send`);
    await p.waitForSelector('.segments');
    const st = await p.evaluate(() => {
      const sel = document.querySelector('.seg-input:checked + label');
      const other = document.querySelector('.seg-input:not(:checked) + label');
      const cs = getComputedStyle(sel);
      return { bg: cs.backgroundColor, otherBg: getComputedStyle(other).backgroundColor, outline: cs.outlineStyle, weight: cs.fontWeight, before: getComputedStyle(sel, '::before').content };
    });
    ok(st.bg !== st.otherBg && st.outline !== 'none' && Number(st.weight) >= 700 && st.before.includes('✓'), 'dark mode: selected segment has background, outline, bold and ✓ ' + JSON.stringify(st));
    await ctx.close();
  }

  // ---- /send and /pay on a phone
  {
    const ctx = await mobileCtx(b);
    await ctx.addInitScript(shareStub);
    const p = await ctx.newPage();
    await p.route(`${RPC}/**`, rpcHandler([[/^Config\(\)$/, goq(CONFIG)], [/^PayStatus/, goq('')]], []));
    await p.goto(`${BASE}/send`);
    await p.waitForSelector('text=Sending needs the Adena browser extension on a computer');
    ok(!(await p.isVisible('.input-amount')), 'phone /send: form folded behind the notice');
    await p.click('button:has-text("Show the form anyway")');
    ok(await p.isVisible('.input-amount'), 'phone /send: form expands');
    const chipH = await p.locator('.chip').first().evaluate((el) => el.getBoundingClientRect().height);
    ok(chipH >= 40, 'touch: chips at least 40px tall (' + chipH + ')');
    await p.goto(`${BASE}/pay?to=${TO}&amount=2.5&ref=phone1`);
    await p.waitForSelector('text=Paying needs the Adena extension on a computer. Open this request there.');
    ok(!(await p.isVisible('button:has-text("Pay 2.5 GNOT")')), 'phone /pay: no Pay button');
    await p.click('button:has-text("Send this page to my computer")');
    const shared = await p.evaluate(() => window.__shared);
    ok(shared.length === 1 && shared[0].url.includes('/pay?to='), 'phone /pay: page handed to the share sheet');
    // /request with a pasted address: double-check required, "keep open" hint hidden once paid
    await p.route(`${RPC}/**`, rpcHandler([[/^Config\(\)$/, goq(CONFIG)], [/^PayStatus/, goq(JSON.stringify({ total: 700000, count: 1, lastPayer: SENDER, lastAt: now }))]], []));
    await p.goto(`${BASE}/request`);
    await p.fill('input[placeholder="g1…"]', TO);
    await p.fill('.input-amount', '1.000');
    await p.click('.amount-option:last-child');
    ok(await p.inputValue('.input-amount') === '1000' && await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'mobile request accepts the whole number without horizontal scrolling');
    await p.fill('.input-amount', '0.7');
    await p.click('button:has-text("Create request link")');
    ok(await p.isVisible('.status-error:has-text("Tick “I checked it” above first.")'), '/request: pasted address must be double-checked');
    await p.check('.confirm-addr input[type=checkbox]');
    await p.click('button:has-text("Create request link")');
    await p.waitForSelector('text=Paid ✓', { timeout: 8000 });
    const widths = await p.locator('.card .btn-row > .btn').evaluateAll(els => els.map(el => el.clientWidth));
    ok(widths.length === 2 && widths[0] === widths[1], 'mobile request: Share and Copy are equally wide');
    ok(!(await p.isVisible('text=Keep this page open to see the payment arrive')), '/request paid: "keep this page open" hidden');
    ok(await p.isVisible('h1#page-title:text-is("You got paid!")') && (await p.locator('.result > .burst').count()) === 1, '/request paid: "You got paid!" title with the coin burst');
    ok((await p.title()) === 'You got paid! · Flick', '/request paid: document title says so too: ' + (await p.title()));
    await ctx.close();
  }

  // At 320px the old fixed-size, single-line amount lost digits and the unit.
  {
    const ctx = await mobileCtx(b);
    const p = await ctx.newPage();
    await p.setViewportSize({ width: 320, height: 700 });
    await p.route(`${RPC}/**`, rpcHandler([[/^Config\(\)$/, goq(CONFIG)], [/^PayStatus/, goq('')]], []));
    await p.goto(`${BASE}/pay?to=${TO}&ref=${'X'.repeat(64)}&amount=1`);
    await p.waitForSelector('.meta-ref code');
    ok(await p.locator('.meta-ref code').evaluate(el => el.textContent.length === 64 &&
      el.getBoundingClientRect().right <= el.closest('.envelope').getBoundingClientRect().right),
      '/pay: a full 64-character request ID fits at 320px');
    for (const value of ['499999999', '9223372036854775807']) {
      await p.goto(`${BASE}/pay?to=${TO}&ref=long&amount=${value}ugnot`);
      await p.waitForSelector('.envelope-amount .unit');
      ok(await p.locator('.envelope').evaluate(el => el.scrollWidth <= el.clientWidth &&
        el.querySelector('.unit').getBoundingClientRect().right <= el.getBoundingClientRect().right),
        '/pay: full amount and unit fit at 320px for ' + value);
    }
    await ctx.close();
  }

  // ---- /send on a computer without Adena: said up front, with the install link
  {
    const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage();
    await p.route(`${RPC}/**`, rpcHandler([[/^Config\(\)$/, goq(CONFIG)]], []));
    await p.goto(`${BASE}/send`);
    ok(await p.waitForSelector('.wallet-panel >> text=Adena is not installed in this browser.', { timeout: 4000 }).then(() => true, () => false), '/send without Adena: said before the form is filled');
    ok(await p.isVisible('.wallet-panel a:has-text("Get Adena at adena.app")'), '/send without Adena: install link in the wallet panel');
    await p.fill('.input-amount', '2');
    await p.click('button:has-text("Create link")');
    ok(await p.waitForSelector('form .status-error a:has-text("Get Adena at adena.app")', { timeout: 4000 }).then(() => true, () => false), '/send without Adena: the error carries the install link');
    await ctx.close();
  }

  // Browser storage can be readable while refusing writes.
  {
    const ctx = await b.newContext();
    await ctx.addInitScript(wallet());
    await ctx.addInitScript(() => {
      const put = Storage.prototype.setItem;
      Storage.prototype.setItem = function (k, v) {
        if (k === 'flick.links.v1') throw new DOMException('Storage full', 'QuotaExceededError');
        return put.call(this, k, v);
      };
    });
    const p = await ctx.newPage();
    await p.route(`${RPC}/**`, rpcHandler([[/^Config\(\)$/, goq(CONFIG)], [/^EnvelopesBy/, goq('[]')]], []));
    await p.goto(`${BASE}/send`);
    await p.waitForSelector('text=Connected');
    await p.fill('.input-amount', '1');
    await ready(p);
    await p.click('button:has-text("Create link")');
    await p.waitForSelector('text=Your Flick is ready', { timeout: 8000 });
    ok(await p.isVisible('text=This browser does not allow saving the link') && await p.evaluate(() => !localStorage.getItem('flick.links.v1')),
      'storage quota: warn the sender and keep the claim link visible');
    await p.route(`${RPC}/**`, rpcHandler([[/^EnvelopesBy/, goq('[]')], [/^EnvelopeOf/, goq(JSON.stringify({
      id: 9, sender: SENDER, amount: 1000000, fee: 30000, created: now, expires: now + 86400,
      kind: 'link', key: await p.evaluate(() => window.__calls[0].messages[0].value.args[0]),
    }))]], []));
    await p.click('a.nav-link:has-text("My Flicks")');
    await p.waitForSelector('.local-list .pill-link', { timeout: 5000 });
    ok(await p.isVisible('.local-list button:has-text("Copy link")'), 'storage quota: temporary link recoverable in the current tab');
    await ctx.close();
  }

  // Updated contract settings and a delayed account read during navigation.
  {
    const ctx = await b.newContext();
    await ctx.addInitScript(wallet());
    const p = await ctx.newPage();
    const settings = { ...JSON.parse(CONFIG), maxExpiryHours: 18, defaultExpiryHours: 6 };
    await p.route(`${RPC}/**`, rpcHandler([[/^Config\(\)$/, () => goq(JSON.stringify(settings))]], []));
    await p.goto(`${BASE}/send`);
    await p.waitForSelector('.seg-input:checked[value="6"]', { state: 'attached', timeout: 5000 });
    ok(await p.isVisible('label:text-is("6 hours")'), '/send: sub-day default is visible and selected');
    await p.waitForSelector('text=Connected');
    await p.fill('.input-amount', '2');
    settings.minFee = 60000;
    await ready(p);
    await p.click('button:has-text("Create link")');
    await p.waitForSelector('text=The details changed.', { timeout: 5000 });
    ok(await p.evaluate(() => !window.__calls.length) && (await p.textContent('.breakdown')).includes('0.06'),
      '/send: changed fee shown before signing');
    await delayAccount(p, 'button:has-text("Create link")');
    await p.click('a.nav-link:has-text("Request")');
    await p.waitForSelector('.page-request');
    await p.evaluate(() => window.finishRead());
    await p.waitForFunction(() => !JSON.stringify(localStorage).includes('seedHex'), null, { timeout: 5000 });
    ok(await p.evaluate(() => !window.__calls.length), '/send: leaving before approval cancels the wallet prompt');
    await ctx.close();
  }

  // ---- bug hunt 13 regressions: /send config retry + expiry, abandoned send, disconnect, account change
  {
    const OTHER = 'g1us8428u2a5satrlxzagqqa5m6vmuze025anjlj';
    const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript(wallet(1500) + `; window.__acct = '${SENDER}'; const ga = window.__FLICK_TEST_WALLET__.GetAccount; window.__FLICK_TEST_WALLET__.GetAccount = async () => { const r = await ga(); r.data.address = window.__acct; return r; };`);
    const p = await ctx.newPage();
    // Config fails on the first read; the contract allows at most 72 hours (default 24).
    let cfgDown = true;
    const C = JSON.parse(CONFIG); C.maxExpiryHours = 72; C.defaultExpiryHours = 24;
    const ok72 = rpcHandler([[/^Config\(\)$/, goq(JSON.stringify(C))]], []);
    await p.route(`${RPC}/**`, (r) => {
      const body = JSON.parse(r.request().postData() || '{}');
      const expr = body.params?.data ? Buffer.from(body.params.data, 'base64').toString() : '';
      if (cfgDown && expr.endsWith('Config()')) return r.abort();
      return ok72(r);
    });
    await p.goto(`${BASE}/send`);
    await p.waitForSelector('text=Connected');
    await p.waitForTimeout(800);
    cfgDown = false;
    await p.fill('.input-amount', '1.5');
    await p.click('button:has-text("Create link")');
    await p.waitForSelector('text=The details changed.', { timeout: 5000 });
    ok(await p.evaluate(() => !window.__calls.length), '/send: review shortened expiry on config retry');
    await ready(p);
    await p.click('button:has-text("Create link")');
    ok(await p.waitForSelector('text=Your Flick is ready', { timeout: 8000 }).then(() => true, () => false), '/send: contract settings re-read on submit after a failed first load');
    const args = (await p.evaluate(() => window.__calls))[0].messages[0].value.args;
    ok(args[2] === '24', '/send: expiry moved to what the contract allows (max 72h → 24h), got ' + args[2]);
    await p.click('button:has-text("Send another")').catch(() => {});
    // An earlier visit's send must not replace a newer form.
    await p.goto(`${BASE}/send`);
    await p.waitForSelector('text=Connected');
    await p.fill('.input-amount', '1.5');
    await ready(p);
    await p.click('button:has-text("Create link")');
    await p.waitForTimeout(300);
    await p.click('a.nav-link:has-text("Request")');
    await p.click('a.nav-link:has-text("Send")');
    await p.waitForSelector('h1:text-is("Send by link")');
    await p.fill('.input-amount', '7');
    await p.waitForTimeout(2500);
    ok(await p.isVisible('.input-amount') && (await p.inputValue('.input-amount')) === '7' && !(await p.isVisible('text=Your Flick is ready')), '/send: an abandoned earlier send does not replace the new form');
    // The Adena account changed since the page read it: a translated message, and the new account is shown.
    await p.evaluate((a) => { window.__acct = a; }, OTHER);
    await ready(p);
    await p.click('button:has-text("Create link")');
    ok(await p.waitForSelector('text=Your Adena account changed. Nothing was sent; check which account is connected and try again.', { timeout: 8000 }).then(() => true, () => false), 'account changed mid-flow: translated message');
    ok(await p.waitForSelector('.wallet-panel >> text=g1us84', { timeout: 4000 }).then(() => true, () => false), 'account changed mid-flow: the new account is shown');
    // "Disconnect" stays disconnected across in-app navigation until Connect is clicked.
    await p.click('.wallet-panel button:has-text("Disconnect")');
    await p.click('a.nav-link:has-text("Request")');
    await p.click('a.nav-link:has-text("Send")');
    await p.waitForSelector('h1:text-is("Send by link")');
    await p.waitForTimeout(1500);
    ok(await p.isVisible('.wallet-panel >> text=Wallet not connected'), 'disconnect survives navigation (no silent reconnect)');
    await p.click('.wallet-panel button:has-text("Connect Adena")');
    ok(await p.waitForSelector('.wallet-panel >> text=Connected', { timeout: 4000 }).then(() => true, () => false), 'Connect reconnects after a disconnect');
    await ctx.close();
  }

  // ---- Unicode request notes, open-amount payment and pasted claim links with trailing text
  {
    const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage();
    const env = { id: 7, kind: 'link', sender: SENDER, amount: 2500000, fee: 30000, created: now - 100, expires: now + 3 * 86400, expired: false, key: PUB, memo: '' };
    await p.route(`${RPC}/**`, rpcHandler([[/^Config\(\)$/, goq(CONFIG)], [/^EnvelopeOf\(7\)$/, goq(JSON.stringify(env))], [/^PayStatus/, goq('')]], []));
    await p.goto(`${BASE}/request`);
    await p.waitForSelector('[role=tab][aria-selected=true]:has-text("Paste an address")', { timeout: 4000 });
    await p.fill('input[placeholder="g1…"]', TO);
    await p.check('.confirm-addr input[type=checkbox]');
    await p.fill('.input-amount', '2.125');
    await p.click('.amount-option:first-child');
    await p.fill('input[placeholder="Pizza on Friday"]', 'café 你好');
    await p.click('button:has-text("Create request link")');
    const requestUrl = new URL(await p.inputValue('.link-input'));
    ok(requestUrl.searchParams.get('note') === 'café 你好' && requestUrl.searchParams.get('to') === TO && requestUrl.searchParams.get('amount') === '2.1250', 'request link preserves a multilingual note, address and amount');
    await p.goto(requestUrl.href);
    ok(await p.waitForSelector('text=café 你好', { timeout: 5000 }).then(() => true, () => false), 'payment page displays original note');
    await p.goto(`${BASE}/pay?to=${TO}&ref=r1`);
    await p.fill('.input-amount', '3.5');
    ok((await p.inputValue('.input-amount')) === '3.5', '/pay: typed amount kept');
    await p.goto(`${BASE}/c`);
    await p.fill('main input', `${BASE}/c#7.${SEED} (expires in 7 days)`);
    await p.click('button:has-text("Open link")');
    ok(await p.waitForSelector('.envelope', { timeout: 8000 }).then(() => true, () => false), '/c paste box: a full link followed by other text opens');
    await p.waitForSelector('[role=tab][aria-selected=true]:has-text("Paste an address")', { timeout: 4000 });
    await p.fill('input[placeholder="g1…"]', TO);
    await p.check('.confirm-addr input[type=checkbox]');
    ok((await p.inputValue('input[placeholder="g1…"]')) === TO && await p.isChecked('.confirm-addr input[type=checkbox]') && !(await p.isDisabled('button:has-text("Claim 2.5 GNOT")')), '/c: address and tick kept (claim button ready)');
    await ctx.close();
  }

  // ---- bug hunt 13: /mine with a damaged saved record and more than 50 records
  {
    const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage();
    const errs = [];
    p.on('pageerror', (e) => { errs.push(e.message); console.log('[pageerror]', e.message); });
    const rec = (i, extra = {}) => ({ id: i, pubKeyHex: i.toString(16).padStart(64, '0'), seedHex: 'ab'.repeat(32), amount: '1000000', fee: '30000', memo: 'm' + i, sender: SENDER, created: Date.now() - i * 1000, expiresHours: 168, chainId: 'dev', realmPath: REALM, ...extra });
    const list = [rec(1), rec(2, { amount: 'abc' }), rec(3, { created: 1e20 }), rec(4, { memo: { a: 1 } }), ...Array.from({ length: 116 }, (_, i) => rec(i + 5))];
    await ctx.addInitScript((v) => { if (location.protocol === 'about:') return; if (!sessionStorage.getItem('seeded')) { localStorage.setItem('flick.links.v1', v); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(list));
    const checked = [];
    await p.route(`${SERVER}/api/settlement/*`, r => {
      const id = r.request().url().split('/').pop();
      const fate = { 7: 'claimed', 8: 'cancelled', 9: 'refunded' }[id] || 'cancelled';
      return r.fulfill({ headers: { 'access-control-allow-origin': '*' },
        json: { chainId: SITE_CFG.chainId, realm: id === '6' ? 'other' : REALM, id, settlement: { height: 24, fate } } });
    });
    let failed = true;
    await p.route(`${RPC}/**`, rpcHandler([[/^EnvelopeOf\((\d+)\)/, (expr) => {
      const id = Number(/\((\d+)\)/.exec(expr)[1]);
      if (id >= 6 && id <= 9) return goq('');
      if (id === 5 && failed) return goq('{');
      return goq(JSON.stringify({ id, kind: 'link', sender: SENDER, amount: 1000000, fee: 30000, created: now - 100,
        expires: now + 360000, expired: id === 1, key: id.toString(16).padStart(64, '0'), memo: '' }));
    }]], checked));
    await p.goto(`${BASE}/mine`);
    await p.waitForSelector('.local-list li.env', { timeout: 8000 });
    ok((await p.locator('.local-list li.env').count()) === 50 && errs.length === 0, '/mine: damaged records skipped, the rest listed (50 per page) ' + JSON.stringify(errs));
    ok((await p.locator('.local-list .env-memo:text-is("m2"), .local-list .env-memo:text-is("m3"), .local-list .env-memo:text-is("m4")').count()) === 0 && await p.isVisible('.local-list .env-memo:text-is("m5")'), '/mine: damaged records are not shown');
    await p.waitForSelector('.local-list .pill:text-is("Expired")');
    const first = p.locator('.local-list li.env').first();
    ok(await first.locator('button:has-text("Copy link")').isVisible(), '/mine: sharing still works after expiry until refunded');
    const retryRow = p.locator('.local-list li.env').nth(1);
    await retryRow.locator('button:text-is("Try again")').waitFor();
    ok(!await retryRow.locator('button:has-text("Copy link")').count(), '/mine: failed checks hide sharing actions');
    const closed = p.locator('.local-list li.env').nth(2);
    await closed.locator('.pill:text-is("No longer claimable")').waitFor();
    ok(await closed.locator('button:has-text("Copy link"),button:text-is("QR")').count() === 0, '/mine: settled links have no copy or QR actions');
    await p.locator('.local-list li.env').nth(5).scrollIntoViewIfNeeded();
    for (const label of ['Claimed', 'Cancelled', 'Refunded']) {
      const pill = p.locator(`.local-list .pill:text-is("${label}")`).first();
      await pill.waitFor({ timeout: 4000 });
      ok(await pill.isVisible(), `/mine: result from matching chain and realm · ${label}`);
    }
    failed = false;
    await retryRow.locator('button:text-is("Try again")').click();
    await retryRow.locator('button:has-text("Copy link")').waitFor();
    ok(checked.filter(x => x.startsWith('EnvelopeOf(')).length < 25, '/mine: saved links outside the viewport load on demand');
    await p.click('.local-list button:has-text("Show 50 more")');
    ok((await p.locator('.local-list li.env').count()) === 100 && await p.isVisible('.local-list button:has-text("Show 17 more")'), '/mine: "Show 50 more" lists the next page');
    await first.scrollIntoViewIfNeeded();
    await first.locator('.pill:text-is("Expired")').waitFor();
    ok(checked.filter(x => x === 'EnvelopeOf(1)').length === 1, '/mine: paging does not repeat the same read');
    await ctx.close();
  }

  // ---- bug hunt 13: /confirm with a malformed 200 body
  {
    const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript(wallet());
    const p = await ctx.newPage();
    await p.route(`${RPC}/**`, rpcHandler([[/^Config\(\)$/, goq(CONFIG)]], []));
    await p.route(`${SERVER}/api/intent/**`, (r) => r.request().method() === 'OPTIONS' ? r.fulfill({ status: 204, headers: cors }) : r.fulfill({ status: 200, headers: cors, body: 'null' }));
    await p.goto(`${BASE}/confirm#i=${'e'.repeat(32)}`);
    ok(await p.waitForSelector('[role=alert]:has-text("The relay can’t help right now.")', { timeout: 8000 }).then(() => true, () => false) && !(await p.isVisible('text=Cannot read')), '/confirm malformed body: translated server error, no raw JS error');
    await ctx.close();
  }

  // ---- desktop without Adena: every address picker switches to "Paste an address" (unless the tabs were used)
  {
    const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage();
    await p.route(`${RPC}/**`, rpcHandler([[/^Config\(\)$/, goq(CONFIG)], [/^PayStatus/, goq('')], [/^EnvelopesBy/, goq('[]')]], []));
    const pasteSelected = () => p.getAttribute('[role=tab]:has-text("Paste an address")', 'aria-selected').then((v) => v === 'true');
    for (const path of ['/request', '/mine']) {
      await p.goto(`${BASE}${path}`);
      await p.waitForSelector('[role=tab]:has-text("Paste an address")');
      ok(await p.waitForSelector('[role=tab][aria-selected=true]:has-text("Paste an address")', { timeout: 4000 }).then(() => true, () => false) && await p.isVisible('input[placeholder="g1…"]'), `${path} without Adena: switches to "Paste an address"`);
    }
    ok(await p.waitForSelector('text=read-only', { timeout: 4000 }).then(() => true, () => false), '/mine without Adena: read-only note shown with the paste tab');
    // The user picked the Adena tab before the check finished: keep it.
    await p.goto(`${BASE}/request`);
    await p.click('[role=tab]:has-text("Adena")');
    await p.waitForTimeout(1500);
    ok(!(await pasteSelected()), '/request: a tab chosen by the user is not switched away');
    await ctx.close();
  }

  // ---- /confirm: an unknown or expired confirmation link (404) says so, with no retry button
  {
    const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript(wallet());
    const p = await ctx.newPage();
    await p.route(`${RPC}/**`, rpcHandler([[/^Config\(\)$/, goq(CONFIG)]], []));
    await p.route(`${SERVER}/api/intent/**`, (r) => {
      if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers: cors });
      r.fulfill({ status: 404, headers: cors, body: JSON.stringify({ error: 'This request does not exist or is too old.', code: 'not_found' }) });
    });
    await p.goto(`${BASE}/confirm#i=${'f'.repeat(32)}`);
    ok(await p.waitForSelector('[role=alert]:text-is("This confirmation link has expired. Ask the bot for a new one.")', { timeout: 8000 }).then(() => true, () => false), '/confirm 404: "this confirmation link has expired"');
    ok(!(await p.isVisible('button:has-text("Try again")')) && (await p.locator('.page-confirm button').count()) === 0, '/confirm 404: no retry button');
    ok(!(await p.isVisible('text=does not exist or is too old')), '/confirm 404: no English server text');
    await ctx.close();
  }

  // ---- /link: platform in the consent text, disabled reasons, success with remaining; phone variants
  {
    const tok = (handle) => `${Buffer.from(`${handle}|9999999999|${'ab'.repeat(16)}`).toString('base64url')}.${'m'.repeat(43)}`;
    const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage();
    let linkBody = null;
    let verification = 'off';
    let linkReply = { status: 200, body: { txHash: 'TElOSw==', delivered: 5, deliveredAmount: 9000000, remaining: 3, remainingCapped: true } };
    await p.route(`${RPC}/**`, rpcHandler([], []));
    await p.route(`${SERVER}/api/link`, (r) => {
      if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers: cors });
      linkBody = JSON.parse(r.request().postData());
      if (verification !== 'off') {
        const code = !linkBody.proof ? 'turnstile_required' :
          verification === 'code' && linkBody.code !== '123456' ? (linkBody.code ? 'link_code_wrong' : 'link_code_required') : '';
        if (code) return r.fulfill({ status: 403, headers: cors, body: JSON.stringify({ code, error: code }) });
      }
      r.fulfill({ status: linkReply.status, headers: cors, body: JSON.stringify(linkReply.body) });
    });
    await p.goto(`${BASE}/link#t=${tok('telegram:42')}`);
    await p.waitForSelector('text=Your Telegram user id will be publicly linked to this address on chain.');
    ok(true, '/link consent names the platform from the token');
    ok(await p.waitForSelector('text=Then type /link to the bot again for a fresh link.', { timeout: 4000 }).then(() => true, () => false), '/link onboarding step 3: fresh link');
    ok(await p.isVisible('.btn-hint:has-text("Choose an address above first.")'), '/link: disabled reason (address)');
    await p.click('text=Paste an address');
    await p.fill('input[placeholder="g1…"]', TO);
    await p.check('.confirm-addr input[type=checkbox]');
    ok(await p.isVisible('.btn-hint:has-text("Tick the box above first.")'), '/link: disabled reason (consent)');
    await p.check('#link-consent');
    await p.click('button:has-text("Set receiving address")');
    await p.waitForSelector('text=Receiving address set', { timeout: 8000 });
    ok(linkBody && linkBody.token === tok('telegram:42') && linkBody.address === TO, '/api/link body');
    ok(await p.isVisible('text=5 waiting Flicks were delivered to your wallet.'), '/link success: delivered');
    ok(await p.isVisible('text=3 more are waiting due to a daily limit. Check /claim later.'), '/link success: remaining (capped)');
    ok(await p.isVisible('text=up to a daily limit during the first week'), '/link success: softened "arrives directly"');
    const linkAgain = async (frag) => {
      await p.goto('about:blank');
      await p.goto(`${BASE}/link#t=${frag}`);
      await p.waitForSelector('#link-consent');
      await p.click('[role=tab]:has-text("Paste an address")');
      await p.fill('input[placeholder="g1…"]', TO);
      await p.check('.confirm-addr input[type=checkbox]');
      await p.check('#link-consent');
      await p.click('button:has-text("Set receiving address")');
    };
    linkReply = { status: 200, body: { txHash: 'TElOSw==', delivered: 5, deliveredAmount: 9000000, remaining: 3, remainingCapped: false } };
    await linkAgain(tok('telegram:43'));
    ok(await p.waitForSelector('text=3 more are still waiting. Check /claim later.', { timeout: 8000 }).then(() => true, () => false), '/link success: pending without a confirmed cap');
    if (process.env.FLICK_TEST_WIDGET) {
      // The full stack serves its real CSP-isolated frame. Stub only Cloudflare.
      await p.route('https://challenges.cloudflare.com/turnstile/v0/api.js*', r => r.fulfill({
        contentType: 'application/javascript',
        body: 'window.turnstile={render:(_,o)=>{if(o.appearance==="interaction-only" && o.action==="flick_link")o.callback("test-proof")}};window.ready()',
      }));
    } else {
      await p.route(SERVER + '/api/link/verify', r => r.fulfill({
        contentType: 'text/html',
        body: '<script>parent.postMessage({type:"flick-turnstile",proof:"test-proof"},' + JSON.stringify(new URL(BASE).origin) + ')</script>',
      }));
    }
    verification = 'normal';
    await linkAgain(tok('telegram:46'));
    await p.waitForSelector('text=Receiving address set', { timeout: 8000 });
    ok(linkBody.proof === 'test-proof' && !linkBody.code, 'normal verification completes without a second click');
    verification = 'code';
    await p.setViewportSize({ width: 375, height: 810 });
    await linkAgain(tok('telegram:47'));
    await p.waitForSelector('#link-code', { timeout: 8000 });
    ok(await p.isDisabled('button:has-text("Verify and set address")'), 'extra check only for flagged links');
    await p.fill('#link-code', '111111');
    await p.press('#link-code', 'Enter');
    await p.waitForSelector('text=Check the six digits in your private message', { timeout: 3000 });
    ok(await p.isChecked('#link-consent') && await p.inputValue('input[placeholder="g1…"]') === TO, 'verification retry keeps consent and address');
    await p.fill('#link-code', '123456');
    await p.click('button:has-text("Verify and set address")');
    await p.waitForSelector('text=Receiving address set', { timeout: 8000 });
    ok(linkBody.code === '123456' && linkBody.proof === 'test-proof', 'mobile verification finishes with one private code');
    verification = 'off';
    linkReply = { status: 200, body: { txHash: '', delivered: 0, remaining: null, remainingCapped: false, alreadyLinked: true } };
    await linkAgain(tok('telegram:48'));
    await p.waitForSelector('text=Flick couldn’t check what’s still waiting.', { timeout: 8000 });
    ok(!(await p.isVisible('text=nothing else to do')), '/link: unknown queue is distinct from a confirmed empty queue');
    // A retry after a lost answer (the first Bind landed): the server says alreadyLinked.
    linkReply = { status: 200, body: { txHash: '', delivered: 0, deliveredAmount: 0, remaining: 0, remainingCapped: false, alreadyLinked: true } };
    await linkAgain(tok('telegram:45'));
    ok(await p.waitForSelector('text=This account already receives at this address — nothing else to do.', { timeout: 8000 }).then(() => true, () => false), '/link alreadyLinked: success view, not an error');
    await p.evaluate(() => { if (location.protocol === 'http:' || location.protocol === 'https:') localStorage.setItem('flick.lang', 'tr'); });
    linkReply = { status: 410, body: { error: 'This link has expired. Ask the bot for a new one with /link.', code: 'token_expired' } };
    await linkAgain(tok('telegram:44'));
    ok(await p.waitForSelector('text=This link has expired', { timeout: 8000 }).then(() => true, () => false), '/link token expiration explained in English');
    ok(!(await p.isVisible('text=Submit it myself with Adena')), '/link: no self-submit');
    await p.goto('about:blank');
    await p.goto(`${BASE}/link#t=abc.DEF-123&p=discord`);
    ok(await p.waitForSelector('h1:has-text("This link is not valid")', { timeout: 4000 }).then(() => true, () => false) && !(await p.isVisible('#link-consent')), '/link damaged token: "not valid" right away, no form');
    await p.goto(`${BASE}/link#t=abc`);
    ok(await p.waitForSelector('text=Ask the bot for a fresh link.', { timeout: 4000 }).then(() => true, () => false), '/link damaged token: ask for a fresh link');
    await ctx.close();

    const m = await mobileCtx(b);
    const q = await m.newPage();
    await q.route(`${RPC}/**`, rpcHandler([[/^BindingOf/, goq(JSON.stringify({ address: TO, boundAt: now - 86400, attester: SENDER, probation: true }))]], []));
    await q.route(`${SERVER}/api/link`, (r) => {
      if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers: cors });
      r.fulfill({ status: 200, headers: cors, body: JSON.stringify({ txHash: 'TElOSw==', delivered: 0, deliveredAmount: 0, remaining: 0 }) });
    });
    await q.goto(`${BASE}/link#t=${tok('discord:42')}`);
    await q.waitForSelector('text=Your Discord user id');
    await q.waitForTimeout(1200);
    ok((await q.locator('.note-onboard, .note-mobile').count()) === 1, 'phone /link: exactly one no-wallet box');
    ok(await q.isVisible('.note-onboard:has-text("On a computer")') && await q.isVisible('.note-onboard:has-text("On that computer")'), 'mobile /link: ask for a fresh link on the computer');
    await q.fill('input[placeholder="g1…"]', TO);
    await q.check('.confirm-addr input[type=checkbox]');
    await q.check('#link-consent');
    await q.click('button:has-text("Set receiving address")');
    await q.waitForSelector('text=Receiving address set', { timeout: 8000 });
    ok(await q.isVisible('text=Check your wallet for transfers. Use /claim to see any waiting Flicks.'), 'phone /link success: nothing waiting');
    ok(!(await q.isVisible('text=Send your own Flick')) && await q.isVisible('a:has-text("Back to Discord")'), 'phone /link success: "Back to Discord" instead of "Send your own Flick"');
    await q.goto(`${BASE}/link#rebind=discord:42`);
    await q.waitForSelector('text=Changing the address needs Adena on a computer, with the wallet that is set now.', { timeout: 8000 });
    ok(!(await q.isVisible('button:has-text("Change receiving address")')), 'phone rebind: notice instead of the form');
    await m.close();
  }
  await b.close();
  console.log(failures ? `${failures} FAILURES` : 'ALL E2E PASSED');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
